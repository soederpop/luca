---
title: Tell me what is on my calendar and find a free slot
description: Two commands. One lists what is on a day. The other finds the first free time that is long enough. It works first on a sample week with no account. Google Calendar is the last step, and it only reads.
recipe: docs/tutorials/16-google-features.md
---

# Tell me what is on my calendar and find a free slot

This manual builds a calendar helper. `luca agenda` shows what is on a day. `luca free-slot` finds the free times in your working hours that are long enough for what you want to do.

It has six pieces and four steps. Two steps start with a question for you.

The first three steps use a sample week in one file. They need no Google account. The last step connects Google Calendar, and only if you say so.

The helper reads only. It cannot add, move or delete an event. It uses no language model: the same question gives the same answer each time.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| sample calendar | file | 0,0 | 4 | One week of events in `calendar-sample/events.json`. |
| calendar source | feature | 0,1 | 4 | Yours. Gives back the events between two times. It has a `sample` mode and a `google` mode. |
| googleCalendar | feature | 0,2 | 4 | Built in. Reads Google Calendar. Only the last step uses it. |
| day planner | feature | 5,0 | 4 | Yours. Makes a day's agenda and finds the free time in it. |
| agenda command | command | 5,1 | 2 | `luca agenda`: what is on a day. |
| free-slot command | command | 7,1 | 2 | `luca free-slot`: the free times that are long enough. |

## Step 1: Make a sample calendar and a calendar source

Everything after this step asks one piece for events: the calendar source. Today it reads a sample file. Later it reads Google Calendar, and nothing else has to change.

- Adds: sample calendar, calendar source

### Prompt

Make a sample calendar and a feature that reads it, in the current project. Read `luca scaffold feature --tutorial` first.

1. Write `calendar-sample/events.json`: one JSON array of events. Each event has the shape that Google Calendar uses: `{ id, summary, location?, start, end }`. For an event with a time, `start` and `end` are `{ "dateTime": "2026-03-09T09:00:00" }`. Write no time zone and no `Z` in the sample, so the times are local times on any computer. For an all-day event, `start` and `end` are `{ "date": "2026-03-09" }`, and the end date is the day after. Use exactly these events:
   - Monday 2026-03-09: `Standup` 09:00 to 09:30. `Design review` 10:00 to 11:30, location `Room 2`. `Lunch with Priya` 12:00 to 13:00. `Dentist` 15:00 to 16:00. `Rent due`, all day.
   - Tuesday 2026-03-10: `Standup` 09:00 to 09:30. `Budget call` 10:00 to 11:00. `Vendor demo` 10:30 to 12:00. The last two overlap on purpose.
   - Wednesday 2026-03-11: no event.
   - Thursday 2026-03-12: `Offsite`, 09:00 to 17:00.
2. Run `luca scaffold feature calendarSource`, then edit `features/calendar-source.ts`.
   - Options: `mode`, `'sample'` or `'google'`, default `'sample'`. `sampleFile`, default `calendar-sample/events.json`.
   - `events({ from, to })` takes two ISO date-time strings and returns a promise of a list of `{ id, title, location, start, end, allDay }`, earliest first. `start` and `end` are ISO strings. `title` is the event's `summary`. An event is in the list when any part of it is between `from` and `to`.
   - In `google` mode, `events()` throws an error with the text `google mode is not connected yet`. The last step replaces this.
   - Read the file with `container.feature('fs')` and build paths with `container.paths`. Import nothing from `fs` or `path`.
   - Give the options and the method a zod description or a JSDoc block.

Check it with `luca eval` in a new process: make `container.feature('calendarSource')`, ask for the events from `2026-03-09T00:00:00` to `2026-03-10T00:00:00`, and print the title and start of each.

### Done when

A new process gets five events for 9 March 2026 from `calendarSource`: Standup, Design review, Lunch with Priya, Dentist and Rent due. Rent due has `allDay: true`.

## Step 2: Show the agenda for a day

The day planner turns a list of events into something you read in five seconds. The command is the thin part that you type.

- Adds: day planner, agenda command
- Connects: calendar source -> day planner (events)

### Prompt

Add a feature that makes a day's agenda, and a command that prints it. The project has a `calendarSource` feature (`features/calendar-source.ts`). Read it first.

1. Run `luca scaffold feature dayPlanner`, then edit `features/day-planner.ts`.
   - Option: `source`, `'sample'` or `'google'`, default `'sample'`. The planner gets its events from `container.feature('calendarSource', { mode: source })`.
   - `agenda(date)` takes a date as `YYYY-MM-DD` and returns a promise of `{ date, allDay: [{ title }], timed: [{ start, end, title, location }] }` for that local day, from midnight to midnight. `start` and `end` are `HH:MM` in local time, on a 24-hour clock. `timed` is in order of start time.
   - Give the option and the method a zod description or a JSDoc block.
2. Run `luca scaffold command agenda`, then edit the file it makes. The command is thin: it calls `dayPlanner.agenda()`.
   - `luca agenda --date <YYYY-MM-DD>`. With no `--date` it uses today.
   - It prints the date with its weekday, then one line `all day: <title>` for each all-day event, then one line for each timed event: `09:00-09:30  Standup`, with the location in brackets when there is one.
   - A day with no event prints `nothing on this day`.
   - `--source sample|google`, default `sample`.
   - `--json` prints the return value of `agenda()` as one JSON object and nothing else.
   - A date that is not `YYYY-MM-DD` prints one line of usage and exits with code 1.

Check it in a new process: `luca agenda --date 2026-03-09`, `luca agenda --date 2026-03-11`, and `luca agenda --date 2026-03-09 --json`.

### Done when

`luca agenda --date 2026-03-09` prints `all day: Rent due` and four timed lines in this order: Standup at 09:00, Design review at 10:00 with `Room 2`, Lunch with Priya at 12:00, Dentist at 15:00. `luca agenda --date 2026-03-11` prints `nothing on this day`.

## Step 3: Find a free slot

A free slot is a gap between events, inside your working hours, that is long enough. The planner works it out with arithmetic, so you can check every answer by hand.

- Adds: free-slot command
- Connects: free-slot command -> day planner (asks)

### You decide

What are your working hours, and what is the shortest slot that is useful to you? If you are not sure, take 09:00 to 17:00 and 30 minutes.

### Prompt

Add the free-slot search to the `dayPlanner` feature (`features/day-planner.ts`) and a command for it. Read the feature first.

1. Add two options to `dayPlanner`: `dayStart` and `dayEnd`, as `HH:MM`. Their defaults are the working hours the person decided. Add the option `minMinutes`; its default is the shortest slot the person decided.
2. Add `freeSlots(date, { minutes })`. It returns a promise of a list of `{ start, end, minutes }` in order, with `start` and `end` as `HH:MM`. The rules:
   - Only the time between `dayStart` and `dayEnd` counts.
   - Each timed event is busy time. Events that overlap or touch make one busy block.
   - An all-day event does not make the day busy.
   - A gap is a free slot when it is at least `minutes` long. `minutes` has the default `minMinutes`.
3. Run `luca scaffold command free-slot`, then edit the file it makes. The command is thin: it calls `dayPlanner.freeSlots()`.
   - `luca free-slot --date <YYYY-MM-DD> --minutes <n>`. With no `--date` it uses today. With no `--minutes` it uses the planner's default.
   - `--from <HH:MM>` and `--to <HH:MM>` replace the working hours for one run.
   - It prints `first free slot: 13:00-15:00 (120 min)`, then the other slots, one per line. With no slot it prints `no free slot of <n> minutes on this day`, and the exit code is still 0.
   - `--days <n>` looks at `n` days from the date and prints the first slot of each day that has one. Its default is 1.
   - `--source sample|google`, default `sample`.
   - `--json` prints the slots as one JSON array and nothing else.

Check it in a new process. Run each of these with `--from 09:00 --to 17:00`, so the answers do not depend on the person's hours:

- `luca free-slot --date 2026-03-09 --minutes 30`: four slots, 09:30-10:00, 11:30-12:00, 13:00-15:00 and 16:00-17:00.
- `luca free-slot --date 2026-03-09 --minutes 45`: the first slot is 13:00-15:00.
- `luca free-slot --date 2026-03-10 --minutes 30`: two slots, 09:30-10:00 and 12:00-17:00. The two events that overlap are one busy block from 10:00 to 12:00.
- `luca free-slot --date 2026-03-12 --minutes 30`: no free slot.
- `luca free-slot --date 2026-03-11 --minutes 30`: one slot, 09:00-17:00.

Then run `luca free-slot --date 2026-03-09` with no other option, and put the answer for the person's own hours in your report.

### Done when

With `--from 09:00 --to 17:00`, the first free slot of 45 minutes on 2026-03-09 is 13:00-15:00, 2026-03-10 has the slots 09:30-10:00 and 12:00-17:00, and 2026-03-12 has no free slot.

## Step 4: Connect Google Calendar

This is the only step that touches a real account. It swaps where the events come from and nothing else. The calendar helper asks Google for read-only access.

- Adds: googleCalendar
- Connects: googleCalendar -> calendar source (events)

### You decide

Do you want to connect your Google Calendar now? The two commands then read your real events. Nothing is added, moved or deleted, and no event leaves this computer. If you are not sure, say "stay on the sample": the builder then writes the Google code and does not read your calendar.

### Prompt

Make the `google` mode of the `calendarSource` feature (`features/calendar-source.ts`) real. Read `luca describe googleAuth` and `luca describe googleCalendar` first. Change no other piece: `dayPlanner` and the two commands stay as they are.

1. In `google` mode, `events({ from, to })` calls `container.feature('googleCalendar').listEvents({ timeMin, timeMax })` and maps each entry of the result's `events` to `{ id, title, location, start, end, allDay }`. `timeMin` and `timeMax` are `from` and `to` as full ISO strings with a time zone, which `new Date(...).toISOString()` gives. An event with `start.date` and no `start.dateTime` is an all-day event. It calls no method of `googleCalendar` that is not in `luca describe googleCalendar`, and it never asks for a scope that can write.
2. Add the option `calendarId` to `calendarSource`. When it is set, pass it to `listEvents` as `calendarId`. When it is not set, the helper uses the person's main calendar.
3. Add `ready()` to `calendarSource`. In `sample` mode it returns `{ ok: true }`. In `google` mode it calls `container.feature('googleAuth').tryRestoreTokens()`. When that gives `false`, it returns `{ ok: false, reason }`, where `reason` is the sign-in text below. When it gives `true`, it returns `{ ok: true, email }` with the e-mail from the `googleAuth` state.
4. In `google` mode, `events()` calls `ready()` first and throws an error with `reason` when it is not ok. Make sure `luca agenda --source google` and `luca free-slot --source google` print that reason as plain text, with no stack trace, and exit with code 1.
5. The sign-in text says these three things, in this order:
   - Make a Google OAuth client and turn on the Google Calendar API for it. The steps are in `.claude/skills/luca-framework/references/tutorials/16-google-features.md`.
   - Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the file `.env` of this project.
   - Run `luca eval "await container.feature('googleAuth').authorize()"` one time and approve the read-only access in the browser.
6. Do not call `authorize()` yourself. It opens a browser and waits for the person.

Check it in a new process:

- `luca agenda --date 2026-03-09` still prints the sample day.
- `luca eval` that calls `container.feature('calendarSource', { mode: 'google' }).ready()` and prints the result.
- When `ready()` is not ok, the step is blocked. Put the sign-in text in your report as the thing the person must do.
- When `ready()` is ok and the person said to connect, run `luca agenda --source google` one time. Put the number of events in your report, and not their titles.
- When the person said to stay on the sample, do not run anything with `--source google` except `ready()`.

### Done when

`luca agenda --date 2026-03-09` still prints the sample day. `luca agenda --source google` prints today's real events, or it prints the three sign-in steps and exits with code 1.
