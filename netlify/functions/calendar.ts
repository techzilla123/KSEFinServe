import type { Handler, HandlerEvent, HandlerContext } from "@netlify/functions";
import { google, calendar_v3 } from "googleapis";
import { createClient } from "@supabase/supabase-js";

// ===== CONFIG =====
// Calendar service for KSEFinServe bookings - timezone: America/Chicago (CST/CDT)
// FORCE REBUILD: 2026-11-06
const SCOPES = ["https://www.googleapis.com/auth/calendar"];
const CLIENT_TIMEZONE = "America/Chicago"; // CDT = America/Chicago
const BUSINESS_HOURS = {
  start: 9,  // 9 AM
  end: 21,   // 9 PM
  sunday: { start: 14, end: 18 }, // 2 PM - 6 PM
};
const SLOT_DURATION_MINUTES = 60;
const GAP_MINUTES = 0; // no gap - only exact busy periods blocked

// ===== SUPABASE CLIENT =====
function getSupabase() {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key);
}

// ===== GOOGLE AUTH =====
function getAuth() {
  const json = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!json) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON not set");
  // Trim whitespace/BOM that can break JSON.parse
  const cleaned = json.trim().replace(/^\uFEFF/, "");
  const credentials = JSON.parse(cleaned);
  
  // Ensure private_key has actual newlines (not escaped \n)
  if (credentials.private_key && credentials.private_key.includes("\\n") && !credentials.private_key.includes("\n")) {
    credentials.private_key = credentials.private_key.replace(/\\n/g, "\n");
  }
  
  return new google.auth.GoogleAuth({
    credentials,
    scopes: SCOPES,
  });
}

function getCalendar() {
  const auth = getAuth();
  return google.calendar({ version: "v3", auth });
}

// ===== HELPERS =====
function parseDateInZone(dateStr: string, zone: string): Date {
  // Convert a wall-clock date in `zone` to an instant. Never rely on the
  // function host's timezone (Netlify runs in UTC).
  const [year, month, day] = dateStr.split("-").map(Number);
  const utcGuess = new Date(Date.UTC(year, month - 1, day));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(utcGuess);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const representedUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const offset = representedUtc - utcGuess.getTime();
  return new Date(utcGuess.getTime() - offset);
}

function formatTimeInZone(date: Date, zone: string): string {
  return date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: zone,
  });
}

function getDayName(date: Date): string {
  return date.toLocaleDateString("en-US", { weekday: "long", timeZone: CLIENT_TIMEZONE });
}

function dateInZone(date: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function getTimezoneOffsetHours(dateStr: string): number {
  // For America/Chicago, calculate DST manually (reliable in Netlify)
  const date = new Date(`${dateStr}T12:00:00`);
  const year = date.getUTCFullYear();
  // DST starts 2nd Sunday March at 2 AM local (8 AM UTC)
  // DST ends 1st Sunday November at 2 AM local (7 AM UTC)

  // Helper: get first Sunday on or after a given date
  const getFirstSunday = (month: number, day: number, hour: number): Date => {
    const d = new Date(Date.UTC(year, month, day, hour, 0, 0));
    const dayOfWeek = d.getUTCDay(); // 0 = Sunday
    const daysToAdd = (7 - dayOfWeek) % 7;
    d.setUTCDate(d.getUTCDate() + daysToAdd);
    return d;
  };

  const marchSecondSunday = new Date(getFirstSunday(2, 1, 6)); // March 1, 6 AM UTC
  marchSecondSunday.setUTCDate(marchSecondSunday.getUTCDate() + 7);
  marchSecondSunday.setUTCHours(8, 0, 0, 0); // 2 AM CDT = 8 AM UTC

  const novemberFirstSunday = getFirstSunday(10, 1, 6); // Nov 1, 6 AM UTC
  novemberFirstSunday.setUTCHours(7, 0, 0, 0); // 2 AM CDT = 7 AM UTC (CDT is UTC-5)

  // In DST period: CDT (UTC-5), else CST (UTC-6)
  if (date >= marchSecondSunday && date < novemberFirstSunday) {
    return -5; // CDT
  }
  return -6; // CST
}

function isWithinBusinessHours(date: Date): boolean {
  // Check business hours in the target timezone (America/Chicago)
  const day = getDayName(date);
  // Get hour in the target timezone
  const hour = date.toLocaleString("en-US", { timeZone: CLIENT_TIMEZONE, hour12: false, hour: "numeric" });
  const hourNum = parseInt(hour);
  if (day === "Sunday") {
    return hourNum >= BUSINESS_HOURS.sunday.start && hourNum < BUSINESS_HOURS.sunday.end;
  }
  return hourNum >= BUSINESS_HOURS.start && hourNum < BUSINESS_HOURS.end;
}

function generateSlotsForDate(dateStr: string): Array<{ start: Date; end: Date; label: string; value: string }> {
  const slots: Array<{ start: Date; end: Date; label: string; value: string }> = [];
  const baseDate = parseDateInZone(dateStr, CLIENT_TIMEZONE);
  const day = getDayName(baseDate);

  let startHour = BUSINESS_HOURS.start;
  let endHour = BUSINESS_HOURS.end;
  if (day === "Sunday") {
    startHour = BUSINESS_HOURS.sunday.start;
    endHour = BUSINESS_HOURS.sunday.end;
  }

  // Get the timezone offset for this date in America/Chicago (handles DST)
  const offsetHours = getTimezoneOffsetHours(dateStr);
  const offsetSign = offsetHours >= 0 ? "+" : "-";
  const offsetAbs = Math.abs(offsetHours);
  const offsetStr = `${offsetSign}${String(offsetAbs).padStart(2, "0")}:00`;

  for (let hour = startHour; hour < endHour; hour += SLOT_DURATION_MINUTES / 60) {
    // Create date in the target timezone by constructing ISO string with explicit offset
    const start = new Date(`${dateStr}T${String(hour).padStart(2, "0")}:00:00${offsetStr}`);
    const endHourVal = hour + SLOT_DURATION_MINUTES / 60;
    const end = new Date(`${dateStr}T${String(endHourVal).padStart(2, "0")}:00:00${offsetStr}`);

    if (isWithinBusinessHours(start)) {
      slots.push({
        start,
        end,
        label: formatTimeInZone(start, CLIENT_TIMEZONE),
        value: start.toISOString(),
      });
    }
  }
  return slots;
}

async function getBusySlots(calendar: calendar_v3.Calendar, calendarId: string, dateStr: string): Promise<Array<{ start: Date; end: Date }>> {
  const dayStart = parseDateInZone(dateStr, CLIENT_TIMEZONE);
  const nextDate = new Date(`${dateStr}T12:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const nextDateStr = nextDate.toISOString().slice(0, 10);
  const dayEnd = parseDateInZone(nextDateStr, CLIENT_TIMEZONE);

  // 1. Google Calendar freebusy
  let allBusy: Array<{ start: Date; end: Date }> = [];

  const res = await calendar.freebusy.query({
    requestBody: {
      timeMin: dayStart.toISOString(),
      timeMax: dayEnd.toISOString(),
      timeZone: CLIENT_TIMEZONE,
      items: [{ id: calendarId }],
    },
  });

  const busy = res.data.calendars?.[calendarId]?.busy ?? [];
  allBusy = busy.map((b) => ({
    start: new Date(b.start!),
    end: new Date(b.end!),
  }));

  // 2. Supabase local bookings (fallback for bookings not synced to Google Calendar)
  const supabase = getSupabase();
  if (supabase) {
    try {
      const { data: bookings } = await supabase
        .from("bookings")
        .select("available_date, available_time")
        .eq("available_date", dateStr)
        .neq("status", "Cancelled");

      if (bookings && bookings.length > 0) {
        for (const booking of bookings) {
          if (booking.available_time) {
            // booking.available_time is ISO string in UTC
            const start = new Date(booking.available_time);
            const end = new Date(start.getTime() + 60 * 60 * 1000); // 1-hour slot
            // Check if this local booking time is not already covered by Google Calendar busy
            const alreadyCovered = allBusy.some((b) =>
              b.start.getTime() === start.getTime() && b.end.getTime() === end.getTime()
            );
            if (!alreadyCovered) {
              allBusy.push({ start, end });
            }
          }
        }
      }
    } catch (e) {
      console.error("Supabase busy slots fetch failed:", e);
    }
  }

  return allBusy;
}

function isSlotAvailable(
  slotStart: Date,
  slotEnd: Date,
  busySlots: Array<{ start: Date; end: Date }>
): boolean {
  // Check if slot overlaps with any busy period (including 1-hour gap)
  for (const busy of busySlots) {
    const gapStart = new Date(busy.start);
    gapStart.setMinutes(gapStart.getMinutes() - GAP_MINUTES);
    const gapEnd = new Date(busy.end);
    gapEnd.setMinutes(gapEnd.getMinutes() + GAP_MINUTES);
    
    // Check overlap: slotStart < gapEnd && slotEnd > gapStart
    if (slotStart < gapEnd && slotEnd > gapStart) {
      return false;
    }
  }
  return true;
}

// ===== NETLIFY FUNCTION =====
export const handler: Handler = async (event: HandlerEvent, _context: HandlerContext) => {
  const calendarId = process.env.GOOGLE_CALENDAR_ID || "primary";
  const calendar = getCalendar();
  
  // CORS
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Content-Type": "application/json",
  };
  
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }
  
  try {
      if (event.httpMethod === "GET") {
        // GET /calendar/availability?date=YYYY-MM-DD
        const date = event.queryStringParameters?.date;
        if (!date) {
          return { statusCode: 400, headers, body: JSON.stringify({ error: "date parameter required" }) };
        }
      
        // Validate date is not in the past (in client timezone)
        const today = new Date();
        const todayStr = dateInZone(today, CLIENT_TIMEZONE);
        if (date < todayStr) {
          return { statusCode: 400, headers, body: JSON.stringify({ error: "Cannot book past dates", slots: [] }) };
        }
     
        // Generate all possible slots for the date
        const allSlots = generateSlotsForDate(date);
      
        // Get busy slots from Google Calendar
        const busySlots = await getBusySlots(calendar, calendarId, date);
      
        // Filter available slots
        const now = Date.now();
        const availableSlots = allSlots.filter((slot) =>
          slot.start.getTime() > now && isSlotAvailable(slot.start, slot.end, busySlots)
        );
      
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            date,
            timezone: CLIENT_TIMEZONE,
            slots: availableSlots.map((s) => ({
              label: s.label,
              value: s.value, // ISO string
              start: s.start.toISOString(),
              end: s.end.toISOString(),
            })),
          }),
        };
      }
    
    if (event.httpMethod === "POST") {
      // POST /calendar/book - create event
      const body = JSON.parse(event.body || "{}");
      const { startTime, endTime, summary, description, reference } = body;
      
      if (!startTime || !endTime) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "startTime and endTime required" }) };
      }
      
      const eventRes = await calendar.events.insert({
              calendarId,
              requestBody: {
                summary: summary || "KSEFinServe Session",
                description: description || "",
                start: { dateTime: startTime, timeZone: CLIENT_TIMEZONE },
                end: { dateTime: endTime, timeZone: CLIENT_TIMEZONE },
                reminders: { useDefault: true },
              },
            });
      if (reference && eventRes.data.id) {
        await getSupabase()?.from("bookings").update({ calendar_event_id: eventRes.data.id }).eq("reference", reference);
      }
      
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          eventId: eventRes.data.id,
          htmlLink: eventRes.data.htmlLink,
        }),
      };
    }

    if (event.httpMethod === "DELETE") {
      const body = JSON.parse(event.body || "{}");
      const reference = String(body.reference || "").trim();
      const authorization = event.headers?.authorization || event.headers?.Authorization || "";
      const token = authorization.replace(/^Bearer\s+/i, "");
      const database = getSupabase();
      if (!reference || !token || !database) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "A booking reference and authenticated admin session are required." }) };
      }
      const { data: userResult, error: authError } = await database.auth.getUser(token);
      const metadata = userResult?.user?.user_metadata || {};
      const permissions = Array.isArray(metadata.permissions) ? metadata.permissions : [];
      if (authError || !userResult?.user || (metadata.role !== "Administrator" && !permissions.includes("bookings"))) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: "Only authorised booking admins can cancel meetings." }) };
      }
      const { data: booking, error: bookingError } = await database.from("bookings")
        .select("status, calendar_event_id, zoom_meeting_id, available_time")
        .eq("reference", reference)
        .maybeSingle();
      if (bookingError || !booking) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: "Booking record not found." }) };
      }
      if (booking.status !== "Cancelled") {
        return { statusCode: 409, headers, body: JSON.stringify({ error: "Mark the booking cancelled before removing its external meetings." }) };
      }

      let calendarEventIds: string[] = booking.calendar_event_id ? [booking.calendar_event_id] : [];
      if (!calendarEventIds.length) {
        const matches = await calendar.events.list({ calendarId, q: reference, maxResults: 30, singleEvents: true, fields: "items(id,description)" });
        calendarEventIds = (matches.data.items || []).filter((item) => item.description?.includes(`Reference: ${reference}`)).map((item) => item.id).filter((id): id is string => !!id);
      }
      for (const eventId of calendarEventIds) {
        try { await calendar.events.delete({ calendarId, eventId }); }
        catch (error: any) { if (error?.code !== 404 && error?.response?.status !== 404) throw error; }
      }

      if (booking.zoom_meeting_id || booking.available_time) {
        const zoomClientId = process.env.ZOOM_CLIENT_ID;
        const zoomClientSecret = process.env.ZOOM_CLIENT_SECRET;
        if (!zoomClientId || !zoomClientSecret) throw new Error("Zoom app credentials are missing; the meeting could not be cancelled.");
        const { data: zoomToken, error: zoomTokenError } = await database.from("zoom_tokens")
          .select("access_token, refresh_token, expires_at")
          .eq("user_id", "admin@ksefinserve.com")
          .single();
        if (zoomTokenError || !zoomToken) throw new Error("No Zoom connection is available to cancel this meeting.");
        let accessToken = zoomToken.access_token;
        if (Date.now() >= zoomToken.expires_at - 5 * 60 * 1000) {
          const refresh = await fetch(`https://zoom.us/oauth/token?grant_type=refresh_token&refresh_token=${encodeURIComponent(zoomToken.refresh_token)}`, {
            method: "POST",
            headers: { Authorization: `Basic ${Buffer.from(`${zoomClientId}:${zoomClientSecret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
          });
          const refreshed = await refresh.json();
          if (!refresh.ok || !refreshed.access_token) throw new Error("Zoom could not refresh its connection; the meeting could not be cancelled.");
          accessToken = refreshed.access_token;
          await database.from("zoom_tokens").update({ access_token: refreshed.access_token, refresh_token: refreshed.refresh_token, expires_at: Date.now() + refreshed.expires_in * 1000, updated_at: new Date().toISOString() }).eq("user_id", "admin@ksefinserve.com");
        }
        let zoomMeetingIds: string[] = booking.zoom_meeting_id ? [String(booking.zoom_meeting_id)] : [];
        if (!zoomMeetingIds.length && booking.available_time) {
          const dayBefore = new Date(booking.available_time);
          const dayAfter = new Date(booking.available_time);
          dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
          dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
          const from = dayBefore.toISOString().slice(0, 10);
          const to = dayAfter.toISOString().slice(0, 10);
          const listed = await fetch(`https://api.zoom.us/v2/users/me/meetings?type=scheduled&from=${from}&to=${to}&page_size=300`, { headers: { Authorization: `Bearer ${accessToken}` } });
          const listing = await listed.json();
          if (!listed.ok) throw new Error(`Zoom meetings could not be searched (${listed.status}).`);
          zoomMeetingIds = (listing.meetings || []).filter((meeting: any) => String(meeting.topic || "").includes(reference)).map((meeting: any) => String(meeting.id));
        }
        for (const meetingId of zoomMeetingIds) {
          const zoomDelete = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(meetingId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (!zoomDelete.ok && zoomDelete.status !== 404) throw new Error(`Zoom meeting removal failed (${zoomDelete.status}).`);
        }
      }
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }
    
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method not allowed" }) };
  } catch (err: any) {
    console.error("Calendar API error:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message || "Internal server error" }),
    };
  }
};
