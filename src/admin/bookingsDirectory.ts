/* Booking records for the KSEFinServe workspace.
   The public /book-now form writes here and the admin console reads from it.

   Rows are written by the anon key (the form is public) and read by the
   authenticated admin session, so both policies are in place on the table. */

import { useCallback, useEffect, useState } from 'react'
import { supabase, isConfigured } from './supabaseClient'

export interface Booking {
  id: string
  reference: string
  firstName: string
  lastName: string
  email: string
  phone: string
  city: string
  province: string
  country: string
  contactMethod: string
  source: string
  route: string
  path: string
  topic: string
  priorities: string[]
  outcome: string
  context: string
  question: string
  availableDate: string
  availableTime: string
  consentContact: boolean
  consentUpdates: boolean
  status: 'Upcoming' | 'Completed' | 'Cancelled'
  adviser: string
  internalNotes: string
  createdAt: string
  updatedAt: string
  // Zoom integration fields
  zoomJoinUrl?: string
  zoomMeetingId?: string
  zoomStartUrl?: string
  calendarEventId?: string
}

/** What the public form sends. */
export interface BookingInput {
  firstName: string
  lastName: string
  email: string
  phone: string
  city?: string
  province?: string
  country?: string
  contactMethod?: string
  source?: string
  route?: string
  path?: string
  topic?: string
  priorities?: string[]
  outcome?: string
  context?: string
  question?: string
  availableDate?: string
  availableTime?: string
  consentContact?: boolean
  consentUpdates?: boolean
  userTimezone?: string
}

/** Build a human-readable reference like SES-2026-001-AB3. */
function buildReference(index: number): string {
  const year = new Date().getFullYear()
  const sequence = String(index + 1).padStart(3, '0')
  // A random suffix keeps references unique when two people submit at once, or
  // when a retried request would otherwise collide with the sequence number.
  const suffix = Math.random().toString(36).slice(2, 5).toUpperCase()
  return `SES-${year}-${sequence}-${suffix}`
}

/** Format a stored date/time the way the admin table expects. */
function formatSessionTime(date: string, time: string): string {
  if (!date && !time) return 'To be arranged'
  if (!date) return `Time ${time}`
  
  let parsed: Date
  
  // Handle ISO datetime strings that may already contain full date+time (2026-12-03T22:00:00.000Z)
  // Also handle cases where time might contain the full ISO string including date
  if (time.includes('T') || time.includes('Z') || (time.includes('.') && time.includes(':'))) {
    // time is already an ISO datetime string (may include full date)
    parsed = new Date(time)
  } else {
    // time is time-only, combine with dateStr
    parsed = new Date(`${date}T${time}`)
  }
  
  // If parsing failed, try parsing the date field alone
  if (Number.isNaN(parsed.getTime())) {
    parsed = new Date(date)
  }
  if (Number.isNaN(parsed.getTime())) return `${date}${time ? ` · ${time}` : ''}`
  
  const day = parsed.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
  const tz = parsed.toLocaleTimeString('en-US', {
    timeZone: 'America/Chicago',
    timeZoneName: 'short',
  }).split(' ').pop() || ''
  const timeStr = parsed.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'America/Chicago',
  })
  return `${day} · ${timeStr} ${tz}`
}

/** The US zone every session time is shown in. */
const US_TIME_ZONE = 'America/Chicago'

/** Short zone abbreviation for a given instant, e.g. "CDT". */
function zoneAbbreviation(instant: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: US_TIME_ZONE,
    timeZoneName: 'short',
  }).formatToParts(instant)
  const part = parts.find((p) => p.type === 'timeZoneName')
  return part?.value ?? 'CT'
}

/**
 * Render the selected slot in United States Central Time.
 *
 * The form collects a wall-clock date and time with no zone attached, so it is
 * read as a local timestamp and then converted to America/Chicago. The admin
 * always sees Central Time regardless of where the client or the admin is.
 */
export function usTimeLabel(date: string, time: string): string {
  if (!date && !time) return 'To be arranged'
  if (!date) return `Time ${time}`
  
  let parsed: Date
  
  // Handle ISO datetime strings that may already contain full date+time (2026-12-03T22:00:00.000Z)
  // Also handle cases where time might contain the full ISO string including date
  if (time.includes('T') || time.includes('Z') || (time.includes('.') && time.includes(':'))) {
    // time is already an ISO datetime string (may include full date)
    parsed = new Date(time)
  } else {
    // time is time-only, combine with dateStr
    parsed = new Date(`${date}T${time || '00:00'}`)
  }
  
  // If parsing failed, try parsing the date field alone
  if (Number.isNaN(parsed.getTime())) {
    parsed = new Date(date)
  }
  if (Number.isNaN(parsed.getTime())) return `${date}${time ? ` · ${time}` : ''}`

  const day = parsed.toLocaleDateString('en-US', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: US_TIME_ZONE,
  })
  if (!time) return `${day} · Central Time`

  const clock = parsed.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: US_TIME_ZONE,
  })
  const shortDate = parsed.toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: US_TIME_ZONE,
  })
  const abbr = zoneAbbreviation(parsed)

  return `${day} · ${clock} ${abbr} (${shortDate})`
}

/** Convert stored UTC ISO time to user's local time for display.
 *  Infers timezone from country if available, otherwise shows UTC. */
export function userLocalTimeLabel(isoTime: string, country?: string): string {
  if (!isoTime) return 'Time to be arranged'
  
  let parsed: Date
  if (isoTime.includes('T') || isoTime.includes('Z') || (isoTime.includes('.') && isoTime.includes(':'))) {
    parsed = new Date(isoTime)
  } else {
    // Not an ISO string, return as-is
    return isoTime
  }
  
  if (Number.isNaN(parsed.getTime())) return isoTime

  // Infer timezone from country
  const countryTimezones: Record<string, string> = {
    'Nigeria': 'Africa/Lagos',       // WAT
    'United States': 'America/Chicago', // CDT/CST
    'United Kingdom': 'Europe/London',  // BST/GMT
    'Canada': 'America/Toronto',       // EDT/EST
    'Ghana': 'Africa/Accra',           // GMT
    'South Africa': 'Africa/Johannesburg', // SAST
    'Kenya': 'Africa/Nairobi',         // EAT
    'United Arab Emirates': 'Asia/Dubai',   // GST
    'Singapore': 'Asia/Singapore',     // SGT
    'Australia': 'Australia/Sydney',   // AEDT/AEST
  }
  
  const tz = countryTimezones[country || ''] || 'UTC'
  
  const day = parsed.toLocaleDateString('en-US', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: tz,
  })
  
  const clock = parsed.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: tz,
  })
  
  // Get timezone abbreviation
  const abbr = parsed.toLocaleTimeString('en-US', {
    timeZone: tz,
    timeZoneName: 'short',
  }).split(' ').pop() || tz

  return `${day} · ${clock} ${abbr}`
}

/** Turn a database row into the shape the admin UI uses. */
function toBooking(row: Record<string, any>): Booking {
  const status = (row.status as string) ?? 'Upcoming'
  return {
    id: row.id,
    reference: row.reference,
    firstName: row.first_name ?? '',
    lastName: row.last_name ?? '',
    email: row.email ?? '',
    phone: row.phone ?? '',
    city: row.city ?? '',
    province: row.province ?? '',
    country: row.country ?? '',
    contactMethod: row.contact_method ?? 'Email',
    source: row.source ?? '',
    route: row.route ?? 'Short form',
    path: row.path ?? '',
    topic: row.topic ?? '',
    priorities: row.priorities ?? [],
    outcome: row.outcome ?? '',
    context: row.context ?? '',
    question: row.question ?? '',
    availableDate: row.available_date ?? '',
    availableTime: row.available_time ?? '',
    consentContact: !!row.consent_contact,
    consentUpdates: !!row.consent_updates,
    status: status === 'Completed' || status === 'Cancelled' ? status : 'Upcoming',
    adviser: row.adviser ?? 'Kayode Samson Elepe, RR',
    internalNotes: row.internal_notes ?? '',
    createdAt: row.created_at ?? '',
    updatedAt: row.updated_at ?? '',
    // Zoom integration fields
    zoomJoinUrl: row.zoom_join_url ?? undefined,
    zoomMeetingId: row.zoom_meeting_id ?? undefined,
    zoomStartUrl: row.zoom_start_url ?? undefined,
    calendarEventId: row.calendar_event_id ?? undefined,
  }
}

export interface BookingDirectory {
  bookings: Booking[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  /** Store a new enquiry from the public form. */
  submitBooking: (input: BookingInput, onZoomReady?: (joinUrl?: string) => void) => Promise<{ error: string | null; reference?: string }>
  updateStatus: (id: string, status: Booking['status']) => Promise<{ error: string | null }>
  saveNote: (id: string, note: string) => Promise<{ error: string | null }>
  deleteBooking: (id: string) => Promise<{ error: string | null }>
}

export function useBookings(): BookingDirectory {
  const [bookings, setBookings] = useState<Booking[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
          const { data, error: err } = await supabase
            .from('bookings')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(500)
          if (err) {
            setError(err.message)
            setBookings([])
          } else {
            setBookings((data ?? []).map((r) => toBooking(r as Record<string, any>)))
          }
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not load bookings.')
          setBookings([])
        } finally {
          setLoading(false)
        }
      }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const submitBooking = useCallback(async (input: BookingInput, onZoomReady?: (joinUrl?: string) => void) => {
        // The reference is built from the current count so it stays readable.
        const { count } = await supabase
          .from('bookings')
          .select('id', { count: 'exact', head: true })
        const reference = buildReference(count ?? 0)

        const { error: err } = await supabase
                  .from('bookings')
                  .insert({
                    reference,
                    first_name: input.firstName.trim(),
                    last_name: input.lastName.trim(),
                    email: input.email.trim(),
                    phone: input.phone.trim(),
                    city: (input.city ?? '').trim(),
                    province: (input.province ?? '').trim(),
                    country: (input.country ?? '').trim(),
                    contact_method: input.contactMethod ?? 'Email',
                    source: (input.source ?? '').trim(),
                    route: input.route ?? input.path ?? 'Short form',
                    path: input.path ?? 'Wealth planning',
                    topic: (input.topic ?? '').trim(),
                    priorities: input.priorities ?? [],
                    outcome: (input.outcome ?? '').trim(),
                    context: (input.context ?? '').trim(),
                    question: (input.question ?? '').trim(),
                    available_date: (input.availableDate ?? '').trim(),
                    available_time: (input.availableTime ?? '').trim(),
                    consent_contact: !!input.consentContact,
                    consent_updates: !!input.consentUpdates,
                    user_timezone: input.userTimezone ?? (typeof window !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC'),
                  })
        if (err) return { error: err.message }
        void refresh()

        // Run integrations after the booking is saved so the form can return
        // immediately instead of waiting for Zoom, Calendar, and email APIs.
        void (async () => {
        // Send confirmation emails (non-blocking)
                        let zoomJoinUrl: string | undefined
                        let zoomMeetingId: string | undefined

                        // Create Zoom meeting if date/time provided
                        if (input.availableDate && input.availableTime) {
                          try {
                            const zoomRes = await fetch(`/.netlify/functions/create-zoom-meeting`, {
                                              method: 'POST',
                                              headers: { 'Content-Type': 'application/json' },
                                              body: JSON.stringify({
                                                reference,
                                                userName: `${input.firstName.trim()} ${input.lastName.trim()}`.trim(),
                                                userEmail: input.email.trim(),
                                                bookingDate: input.availableDate,
                                                bookingTime: input.availableTime,
                                                topic: input.topic,
                                                path: input.path,
                                                duration: 60,
                                              }),
                                            })
                                            const zoomData = await zoomRes.json()
                                            if (zoomData.success) {
                                              zoomJoinUrl = zoomData.join_url
                                              zoomMeetingId = zoomData.meeting_id
                                            } else {
                                              console.error('Zoom meeting creation failed:', zoomData.error)
                                            }
                                          } catch (zoomErr) {
                                            console.error('Zoom meeting creation error:', zoomErr)
                                          }
                                        }

                        onZoomReady?.(zoomJoinUrl)

                // Create Google Calendar event (non-blocking)
                if (input.availableDate && input.availableTime) {
                  try {
                    // availableTime is an ISO string in UTC (e.g., "2026-11-11T14:00:00.000Z" for 8 AM CDT)
                    // Extract CDT components and build proper CDT datetime string for Google Calendar
                    const utcTime = new Date(input.availableTime);
                    const cdtParts = utcTime.toLocaleString("en-US", {
                      timeZone: "America/Chicago",
                      year: "numeric",
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                      hour12: false,
                    }).replace(",", "").split(" ");
                    const [month, day, year] = cdtParts[0].split("/");
                    const [hour, minute, second] = cdtParts[1].split(":");
                    const startTime = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
    
                    // Add 1 hour for end time
                    const endDate = new Date(utcTime.getTime() + 60 * 60 * 1000);
                    const endParts = endDate.toLocaleString("en-US", {
                      timeZone: "America/Chicago",
                      year: "numeric",
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                      hour12: false,
                    }).replace(",", "").split(" ");
                    const [endMonth, endDay, endYear] = endParts[0].split("/");
                    const [endHour, endMinute, endSecond] = endParts[1].split(":");
                    const endTime = `${endYear}-${endMonth}-${endDay}T${endHour}:${endMinute}:${endSecond}`;
    
                    const description = `KSEFinServe Session Booking

Reference: ${reference}
Client: ${input.firstName.trim()} ${input.lastName.trim()}
Email: ${input.email.trim()}
Phone: ${input.phone.trim()}
${input.path ? `Discussion Path: ${input.path}\n` : ''}
Topic: ${input.topic}
Priorities: ${(input.priorities || []).join(', ')}
Outcome: ${input.outcome}
Context: ${input.context}
Question: ${input.question}
Contact Method: ${input.contactMethod}
Source: ${input.source}
Consent Contact: ${input.consentContact}
Consent Updates: ${input.consentUpdates}${zoomJoinUrl ? `

Zoom Meeting: ${zoomJoinUrl}` : ''}`
    
                    const calendarResponse = await fetch(`/.netlify/functions/calendar`, {
                                                  method: 'POST',
                                                  headers: { 'Content-Type': 'application/json' },
                                                  body: JSON.stringify({
                                                    startTime,
                                                    endTime,
                                                    summary: `KSEFinServe Session - ${input.firstName.trim()} ${input.lastName.trim()}`,
                                                    description,
                                                    reference,
                                                  }),
                                                })
                    await calendarResponse.json()
                  } catch (calErr) {
                    console.error('Google Calendar booking failed:', calErr)
                  }
                }

                // Send confirmation emails (non-blocking)
                try {
                  const { sendBookingConfirmation } = await import('@/lib/email')
                  await sendBookingConfirmation({
                    userEmail: input.email.trim(),
                    userName: `${input.firstName.trim()} ${input.lastName.trim()}`.trim(),
                    userPhone: input.phone ?? 'Not provided',
                    bookingDate: input.availableDate ? new Date(input.availableDate).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : 'To be arranged',
                    bookingTime: input.availableTime || 'To be confirmed',
                    serviceType: input.topic || input.path || 'Wealth Strategy Session',
                    city: input.city,
                    province: input.province,
                    country: input.country,
                    route: input.route,
                    path: input.path,
                    topic: input.topic,
                    priorities: input.priorities,
                    outcome: input.outcome,
                    context: input.context,
                    question: input.question,
                    consentContact: input.consentContact,
                    consentUpdates: input.consentUpdates,
                    contactMethod: input.contactMethod,
                    source: input.source,
                    reference,
                    zoomJoinUrl,
                    zoomMeetingId,
                  })
                } catch (err) {
                  console.error('Booking confirmation emails failed to send:', err)
                }

        })().catch((err) => console.error('Booking follow-up tasks failed:', err))

        return { error: null, reference }
      }, [refresh])

  const updateStatus = useCallback(async (id: string, status: Booking['status']) => {
    const { error: err } = await supabase
      .from('bookings')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
    if (err) return { error: err.message }
    if (status === 'Cancelled') {
      const booking = bookings.find((row) => row.id === id)
      if (booking?.reference) {
        const { data: sessionData } = await supabase.auth.getSession()
        const response = await fetch('/.netlify/functions/calendar', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', ...(sessionData.session?.access_token ? { Authorization: `Bearer ${sessionData.session.access_token}` } : {}) },
          body: JSON.stringify({ reference: booking.reference }),
        })
        const result = await response.json().catch(() => ({}))
        if (!response.ok) return { error: result.error ?? 'The booking was cancelled, but its Zoom or calendar meeting could not be removed.' }
      }
    }
    await refresh()
    return { error: null }
  }, [bookings, refresh])

  const saveNote = useCallback(async (id: string, note: string) => {
    const { error: err } = await supabase
      .from('bookings')
      .update({ internal_notes: note, updated_at: new Date().toISOString() })
      .eq('id', id)
    if (err) return { error: err.message }
    await refresh()
    return { error: null }
  }, [refresh])

  const deleteBooking = useCallback(async (id: string) => {
    const booking = bookings.find((row) => row.id === id)
    if (!booking) return { error: 'Booking not found. Refresh and try again.' }
    const { error: statusError } = await supabase.from('bookings').update({ status: 'Cancelled', updated_at: new Date().toISOString() }).eq('id', id)
    if (statusError) return { error: statusError.message }
    const { data: sessionData } = await supabase.auth.getSession()
    const response = await fetch('/.netlify/functions/calendar', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...(sessionData.session?.access_token ? { Authorization: `Bearer ${sessionData.session.access_token}` } : {}) },
      body: JSON.stringify({ reference: booking.reference }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) return { error: result.error ?? 'The booking was cancelled, but the external meeting could not be removed.' }
    const { error: err } = await supabase.from('bookings').delete().eq('id', id)
    if (err) return { error: err.message }
    await refresh()
    return { error: null }
  }, [bookings, refresh])

  return { bookings, loading, error, refresh, submitBooking, updateStatus, saveNote, deleteBooking }
}

/** Session time label used by the admin table. */
export function sessionTimeLabel(booking: Booking): string {
  return formatSessionTime(booking.availableDate, booking.availableTime)
}

/** Duration shown alongside the session time. */
export function sessionDuration(booking: Booking): string {
  if (booking.status === 'Completed') return 'Completed session'
  if (booking.status === 'Cancelled') return 'Cancelled'
  return 'Proposed · 1 hour'
}
