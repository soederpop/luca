---
title: Connect an API
description: Give an assistant a tool that lives on the internet. You name the API and what you want from it. You get a client for it, a command to try it by hand, and an assistant that calls it when a question needs it.
recipe: docs/tutorials/09-clients.md
---

# Connect an API

Many tools have an API: a set of web addresses that programs can ask for data. This manual connects one of them to an assistant, so the assistant can look things up there while it answers you.

It has six pieces and four steps. One step starts with a question for you.

The manual connects calls that read data. It does not build a call that sends, creates, changes or deletes something. Such a call needs you to approve each use, and that is a different build.

The sample path uses Open-Meteo, a public weather API. It needs no account and no key, but it does need the internet.

Some tools describe themselves to programs. If yours publishes an OpenAPI description, `luca describe openapi` shows a shorter road. If it has an MCP server, see `luca describe mcpBridge`. This manual takes the plain road, which works for every API.

## Pieces

| Piece | Kind | Slot | Width | What it does |
|---|---|---|---|---|
| api notes | file | 0,0 | 4 | `docs/api-notes.md`: the API's address, the calls you want, and a real answer from each. |
| rest client | client | 0,1 | 4 | Built in. Calls a web address and gives back the parsed answer. |
| api client | client | 0,2 | 4 | Yours. One method for each call in the notes, with plain names. |
| try command | command | 5,0 | 4 | A command that makes the calls from a terminal. No model needed. |
| api tools | file | 5,1 | 4 | `assistants/apiHelper/tools.ts`: the client's methods as tools a model can call. |
| api helper | assistant | 5,2 | 4 | Yours. Calls the API when a question needs it, and says so when the API cannot answer. |

## Step 1: Choose the API and prove it answers

Before any code is written, the builder calls the API by hand and writes down what comes back. Those notes are what every later step reads.

- Adds: api notes, rest client

### You decide

Which API do you want to connect, and what do you want to ask it? Give the address of its documentation and one to three things you want to look up. If it needs a key, put the key in an environment variable and give only the variable's name. Do not paste the key in this chat. If you only want to try this out, say "make a sample" and you get Open-Meteo, a free weather API with no key: find a place by name, and get the weather there now.

### Prompt

Find out how to call the person's API, prove each call with the built-in rest client, and write the notes that later steps read. Read `luca describe rest` first. Write no client and no command in this step.

1. If the person said to make a sample, the API is Open-Meteo, with the id `weather` and two calls:
   - Find a place: `GET https://geocoding-api.open-meteo.com/v1/search` with the query parameters `name` and `count=1`. The answer has `results`, a list of places with `name`, `country`, `latitude`, `longitude`. A name it does not know gives an answer with no `results`.
   - Weather now: `GET https://api.open-meteo.com/v1/forecast` with `latitude`, `longitude` and `current=temperature_2m,wind_speed_10m`. The answer has `current` (`time`, `temperature_2m`, `wind_speed_10m`) and `current_units`.
   The two calls are on two hosts.
2. If the person named an API, read its documentation and pick the one to three calls that give what they asked for. Take only calls that read data. If the person asked for something that sends, creates, changes or deletes, do not build it: list it in the notes under `Not built`, with the reason. Pick an id for the API: one short word in lower case, such as `weather`.
3. Make each call once in `luca eval` with `container.client('rest', { baseURL, json: true })`. The rest client returns errors as values, it does not throw: read the result.
4. If the API needs a key, read it from the environment variable the person named. Never print the key, and never write it in a file. If that variable is empty, the step is blocked: say which variable to set.
5. Write `docs/api-notes.md` with these sections:
   - `# <API name>` and one line that says what it is.
   - `## Id`: the id you picked.
   - `## Key`: `none`, or the name of the environment variable and where the key goes (which header or parameter).
   - `## Calls`: for each call, a plain name in camelCase (such as `findPlace`), the method, the full address, each parameter with its meaning, and the real answer you got, cut down to the fields that matter, in a `json` block.
   - `## Not built`: calls the person asked for that change data, or `nothing`.
   - `## Other ways in`: one line each, whether the API publishes an OpenAPI description or has an MCP server, with the address if you found one. This is a note for the person. Later steps do not use it.

If a call does not answer (no internet, a wrong address, a refused key), the step is blocked: put the status and the message in your report.

### Done when

`docs/api-notes.md` exists and holds, for each call, its address, its parameters and a real answer that the builder got from the API in this step.

## Step 2: Wrap it in a client

The rest client can call any address. A client of your own gives the calls names, so the next pieces say `findPlace('Lisbon')` and do not care about addresses.

- Adds: api client
- Connects: api client -> rest client (HTTP)

### Prompt

Make a client for the API that `docs/api-notes.md` describes. Read that file first, then `luca scaffold client --tutorial`.

Scaffold it with `luca scaffold client <id>`, where `<id>` is the id in the notes (`weather` for the sample), then edit the file it makes.

- It extends `RestClient`. Set the main address as the default of the `baseURL` option. Do not override the constructor.
- It has one method for each call in the notes, with the name the notes give. Each method takes plain arguments and returns a small plain object with only the fields that matter, with plain names. For the sample:
  - `findPlace(name)` returns `{ name, country, latitude, longitude }`, or `null` when the API knows no such place.
  - `currentWeather(latitude, longitude)` returns `{ time, temperature, windSpeed, units: { temperature, windSpeed } }`.
- When a call is on another host than `baseURL`, as the place search of the sample is, make that call with a second `this.container.client('rest', { baseURL: '<the other host>', json: true })`.
- The rest client returns a failed call as a value with `name: 'AxiosError'` or a `code`. Check for that shape in each method. A method whose call failed returns `{ error: '<one plain line>' }`. It does not throw, and it does not pass the raw error on.
- If the notes name a key variable, read `process.env.<NAME>` when a call is made and send it the way the notes say. When it is empty, return `{ error: 'Set <NAME> first.' }`. Never write the key in a file.
- Add no method that sends, creates, changes or deletes data.
- Give the class and each method a JSDoc block with `@param`, `@returns` and `@example`, so `luca describe <id>` reads well.

Check it in a new process: `luca describe <id>`, then `luca eval` that calls each method once with real arguments and prints the results. For the sample: `findPlace('Lisbon')`, then `currentWeather` with the latitude and longitude it gave, then `findPlace('Qqqqzzzz')`, which must give `null`.

If `container.client('<id>')` is not found in the new process, read `luca describe helpers` and the discovery section of the client tutorial, and say in your report what was needed.

### Done when

`luca describe <id>` shows the client with its methods, and a new process gets real data back from each method.

## Step 3: Try it from the command line

A command lets you check the API with your own eyes before a model is involved. When an assistant gives a strange answer later, this command tells you whether the API or the model is at fault.

- Adds: try command
- Connects: try command -> api client (calls)

### Prompt

Add a command that makes the calls of `docs/api-notes.md` from a terminal. Read the notes and the client file `clients/<id>.ts` first.

Scaffold it with `luca scaffold command <id>`, where `<id>` is the id in the notes, then edit the file it makes. It is thin: it uses `container.client('<id>')` and imports no HTTP package and nothing from `fs` or `path`.

- For the sample, `luca weather <place>` finds the place, gets the weather there, and prints one line: `Lisbon, Portugal: 9.7 °C, wind 7.1 km/h`. Take the units from the client's answer. Do not write them in the code.
- For the person's own API, give the command one form for each client method, as the first word after the command, and print the result in one to five plain lines. Say in your report which forms you made.
- `--json` prints the result as one JSON object and nothing else.
- When a client method returns `{ error }`, or `null` for something not found, the command prints one clear line (for the sample: `No place named Qqqqzzzz.`) and exits with code 1. Do not use try/catch for this.
- With no argument it prints one line of usage and exits with code 1.

Run it in new processes: once with a real argument, once with `--json`, and once with an argument the API does not know.

### Done when

The command prints real data from the API for a good argument, valid JSON with `--json`, and one clear line with exit code 1 for an argument the API does not know.

## Step 4: Hand it to an assistant

The last step makes the client's methods into tools. The model reads the description of each tool and decides by itself when a question needs one.

- Adds: api tools, api helper
- Connects: api helper -> api tools (calls); api tools -> api client (uses)

### Prompt

Make an assistant named `apiHelper` whose tools are the methods of the client in `clients/<id>.ts`. Read `docs/api-notes.md`, the client file and `luca scaffold assistant --tutorial` first. Then run `luca scaffold assistant apiHelper` and edit what it makes.

- In `assistants/apiHelper/tools.ts`, export one function for each client method, with the same name, and a matching entry in `schemas`. Each function calls `container.client('<id>')` and returns what the method returns. Remove the example tool of the scaffold.
- Each schema has a `.describe()` on the object and on every field. The description says what the tool gives back, in what units, and when not to use it. Use `z.string()` and `z.number()` fields. Do not use `z.any()`.
- A tool passes `{ error }` and `null` on as they are. It does not throw.
- Add no tool that sends, creates, changes or deletes data. Add no file tools and no `use` export.
- The system prompt in `assistants/apiHelper/CORE.md` holds these rules, in plain words:
  1. Say in one line what the API is and what you can look up there. Take this from the notes.
  2. For a question that the API can answer, call the tool. Never answer such a question from what you know.
  3. Give the values with their units, as the tool gave them. Do not round them and do not change the units.
  4. When a tool gives an error or finds nothing, say that in one sentence. Do not guess a value.
  5. When a question is outside the API, say `I can only look that up in <API name>.`
  6. Keep answers short: one to three sentences.
- Do not set a provider or a model in the assistant's files. It uses the default the person has.

Check it in new processes with three questions:

```
luca eval "await container.feature('assistantsManager').testAssistant({ name: 'apiHelper', message: '<the question>' })"
```

1. A question the API can answer. For the sample: `What is the weather in Lisbon now?` The `toolCalls` list shows the tools were called, and the reply holds the same value that the command of step 3 prints at that time.
2. A question about something the API does not know. For the sample: `What is the weather in Qqqqzzzz?` The reply says it found nothing, and gives no number.
3. A question outside the API: `Who wrote Hamlet?` The reply is the sentence of rule 5, and `toolCalls` is empty.

Put the three questions, the replies and the tool calls in your report.

If no model answers on this computer, the step is blocked: say which provider Luca tried. If the client is not found inside `tools.ts`, read `luca describe helpers` and say in your report what was needed.

End your report with the line the person needs: `luca chat apiHelper`.

### Done when

In a new process, the api helper answers a question with live data and its tool calls show a call to the API, and it gives no value for something the API does not know.
