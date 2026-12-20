// New domains start slowly. Days since the warm-up start decide the daily limit,
// and the client's own maximum is a ceiling on top.
export function dailyCap(domain, now = new Date()) {
  const days = Math.floor((now - new Date(domain.warmup_start)) / 86_400_000);
  const ramp = days < 7 ? 10 : days < 14 ? 20 : days < 21 ? 40 : days < 28 ? 80 : Infinity;
  return Math.min(ramp, domain.daily_cap_max);
}

const parts = (now, tz) => {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const o = Object.fromEntries(f.formatToParts(now).map((p) => [p.type, p.value]));
  return { weekday: o.weekday, minutes: Number(o.hour) * 60 + Number(o.minute) };
};

// Weekdays, inside the window, in the client's own time zone.
export function inWindow(now, tz, startHour, endHour) {
  const { weekday, minutes } = parts(now, tz);
  return !['Sat', 'Sun'].includes(weekday) && minutes >= startHour * 60 && minutes < endHour * 60;
}

// How many may have gone out by now if the day's limit is spread across the window.
export function allowedByNow(cap, now, tz, startHour, endHour) {
  const { minutes } = parts(now, tz);
  const frac = Math.min(1, Math.max(0, (minutes - startHour * 60 + 1) / ((endHour - startHour) * 60)));
  return Math.max(1, Math.ceil(cap * frac));
}

export const dayStart = (now, tz) => {
  const { minutes } = parts(now, tz);
  return new Date(now.getTime() - minutes * 60_000 - now.getUTCSeconds() * 1000 - now.getUTCMilliseconds());
};
