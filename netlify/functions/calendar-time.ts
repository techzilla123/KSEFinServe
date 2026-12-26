export interface AvailableSlot {
  start: Date;
  end: Date;
  label: string;
  value: string;
}

function datePartsInTimezone(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
  };
}

export function dateInTimezone(date: Date, timeZone: string): string {
  const { year, month, day } = datePartsInTimezone(date, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function addCalendarDays(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function zonedDateTimeToDate(date: string, hour: number, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const target = Date.UTC(year, month - 1, day, hour);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const values = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map((part) => [part.type, part.value])
    );
    const representedAsUtc = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second)
    );
    const adjusted = target - (representedAsUtc - candidate);
    if (adjusted === candidate) break;
    candidate = adjusted;
  }

  return new Date(candidate);
}

export function localDayRange(date: string, timeZone: string): { start: Date; end: Date } {
  return {
    start: zonedDateTimeToDate(date, 0, timeZone),
    end: zonedDateTimeToDate(addCalendarDays(date, 1), 0, timeZone),
  };
}

export function businessDatesForLocalDay(date: string, timeZone: string, businessTimeZone: string): string[] {
  const { start, end } = localDayRange(date, timeZone);
  const firstDate = dateInTimezone(start, businessTimeZone);
  const lastDate = dateInTimezone(new Date(end.getTime() - 1), businessTimeZone);
  const dates: string[] = [];

  for (let current = firstDate; current <= lastDate; current = addCalendarDays(current, 1)) {
    dates.push(current);
  }

  return dates;
}

export function generateSlotsForDate(
  date: string,
  businessTimeZone: string,
  slotDurationMinutes: number,
  businessHours: { start: number; end: number; sunday: { start: number; end: number } }
): AvailableSlot[] {
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  const { start, end } = weekday === 0 ? businessHours.sunday : businessHours;
  const slots: AvailableSlot[] = [];

  for (let hour = start; hour < end; hour += slotDurationMinutes / 60) {
    const slotStart = zonedDateTimeToDate(date, hour, businessTimeZone);
    const slotEnd = new Date(slotStart.getTime() + slotDurationMinutes * 60_000);
    slots.push({
      start: slotStart,
      end: slotEnd,
      label: slotStart.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
        timeZone: businessTimeZone,
      }),
      value: slotStart.toISOString(),
    });
  }

  return slots;
}
