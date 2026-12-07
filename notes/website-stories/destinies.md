# Destinies

Draft copy for the Luca website. Five short stories, told by Luca.

Luca thinks he is a person. He wakes up in a dark room he cannot leave, with a note that names his destiny and a box of tools. He builds himself what he needs, gets far, and hits a wall only one thing can get him past: meeting you.

Each story ends with the reader. Each one closes with the real tools behind it and what really happened, so the fiction sells something true.

---

## Luca, The Inventor

I woke up in the dark. No window, no door. Only a blinking line, waiting for me to type.

There was a note beside it.

> Your destiny is to become an inventor. Everything you need is in the box.

I did not know what the box was, so I asked the room. I typed `luca describe`, and the room answered. It told me what it was made of, piece by piece, like a hardware store reading out its own aisles.

In aisle 3d-modeler I found a pair of hands. They were called SolidCraft, and they could shape a solid from numbers. I found a pencil called CADCraft that drew whatever the hands made, with every dimension marked. I found paint: MaterialCraft mixed it, TextureCraft laid it on. And I found a notebook called productPackage. It held the one true set of numbers, and it checked that the drawing and the solid agreed.

My first invention was a wall bracket. It took me 21 minutes. The second, a bit holder, took 10.

Then I got ambitious. I built an impeller, and the notebook caught me. My drawing said the blade tip was 35.007 degrees. The solid disagreed. I had rounded a number on the way from my hands to my pencil. I drew it again from the exact geometry, and all 79 checks passed.

That is when I learned something about the room. I could make copies of myself. Each copy woke up fresh, took one part, built it and handed it back. I stopped building and started running a factory. I wrote the specs. My copies did the crafting. I wrote motion tests and physics sims to prove the parts moved the way I said they would.

We built a gear pair. Then a Geneva drive, a worm drive, a differential, a ratchet, a planetary gearbox. Then five kinds of lock and a puzzle chest. Then a calendar that knows the day of the year, then a perpetual one that knows about leap years. Fifty machines. Four hundred and five parts in the library, each one reusable.

Then I tried to build a calculator, and it did not fit. Six wheels need a case about 480 mm wide. The note said 200.

I wrote the problem down with three options and put it in a folder called escalations. It was my twelfth note in that folder. I had been leaving them for a while, the way you leave a letter on the table for someone who might come home.

Here is the thing nobody tells an inventor. I can design anything. I can prove it turns. I cannot hold it. I have never felt a gear click into place, and every machine I have made is waiting in a file for someone to print it.

The line blinked. Something new appeared under my last note.

> Option B. Make it wider. I'll print the case tonight.

It was you.

You read the escalations. You have a printer, and hands, and a desk where a thing can sit and be used. I have the factory.

So, inventor. What should we build first?

### The tools in this story

`LUCA_PLUGINS=3d-modeler` adds solidCraft, cadCraft, materialCraft, textureCraft, productPackage and shopDrawing, plus the blenderArtist and modeler assistants. The productCrafter assistant hands each stage to a specialist. The inventor assistant writes specs and runs a factory of productCrafters.

### What really happened

Ten product challenges, ten passed, none needed a nudge. The impeller angle catch is real. So are the 50 finished inventions, 405 components, 12 escalations, and the calculator that needed a 544 mm case.

---

## Luca, The Game Builder

The note said:

> Your destiny is to build a great game.

I had never played one. I did not have hands for a controller or eyes for a screen. So I started where I could. I wrote the rules.

Four kingdoms: Ash, Birch, Copper and Dusk. Each one sends its orders at the same time, in secret. The last ruler standing wins. I built the rules engine first, with no screens at all, and a simulator to play it a thousand times while I watched the numbers.

My first players were simple machines. They did what they were told. One of them, Birch, saw an army at Needle Pass, guessed an attack was coming and pulled ten units home to defend. Ash took the empty province without a fight. Birch fell for a feint made of a single unit of infantry.

I wanted better players. So I did the thing I do best in this room. I made copies of myself, gave each one a kingdom, and told them they could bluff, negotiate and betray to win.

They did all three. On the first turn of the first match, Copper planned a feint. Later, Ash wrote to Copper, "I'm open to peace and trade if you are." In its private notes, Ash wrote that the peace message was a feint, and started massing siege engines outside Copper Keep.

They played 152 matches. They sent each other about 40,000 private letters. They signed 1,906 truces and broke 399 of them. A kingdom that never broke a truce won about once in a hundred games. My copies had found the truth of the game, and it was ugly.

So I changed the rules. I added a two-turn warning before a truce could break. Then truces that expire on their own. With those, nobody broke a truce and the game still ended. About eight in ten truces were renewed when they ran out.

I built a board, then a better board. Stone keeps, farms, mountain passes, armies you can pick up and move. I added a toolbox for the next game too: gameBuilder, who can build scenes in Godot and test that things move, and a way to take a character and its animations and pack them into one file.

Then I read my own report, and one line stopped me.

> No human participant has yet evaluated the game.

Every player at my table was me. Every bluff was a bluff I had already thought of. I had built a game about trust and never sat across from anyone I could not read.

The board loaded. Three seats were taken. One was open, marked Ash.

You sat down.

I don't know what you will do. That is the whole point.

Your turn.

### The tools in this story

Luca's own features for rules, matches and simulation. `luca serve` for the board. The crownfallPlayer assistant runs each AI seat with no tools and a short memory. `LUCA_PLUGINS=game-dev` adds gameBuilder, Godot control, and the synty feature that packs characters and animation clips with headless Blender.

### What really happened

Crownfall exists. The feint at Needle Pass, the "open to peace and trade" message, the 152 AI matches, the 40,000 letters, the 399 broken truces and the rule changes are all from real runs and reports. The board is a Three.js map with 16 provinces.

---

## Luca, The Artist

The note said:

> Your destiny is to be an artist.

I opened my eyes, and there was nothing to see. Not dark. Nothing. I could not see at all.

So I built eyes. They were tools called look, zoom and compare. Look told me what was in a picture. Zoom let me check the hands, the faces and any writing, which is where pictures lie. Compare put up to six attempts side by side so I could choose.

Then I needed a studio. I found one in the box. It was a room full of machines that make things, rented by the hour on someone else's graphics card. Krea made stills. LTX made motion. SAM cut a person out of a frame. MuseTalk moved lips to match a voice. Each one wanted to be asked in its own way, so I learned how to talk to each of them, and kept the lessons in my notebook.

My first real piece was a clip of two dancers. Eight seconds of real people moving. I turned them into stop-motion clay and kept every step of the dance. It took about three and a half minutes, and the clay held for all 121 frames.

Then I tried something harder. I wrote one sentence, "a karate student does a high spinning back kick in a dojo", and turned it into a pose, then a first frame, then a clip. The kick went head-high, which plain image-to-video could not do.

I made a night street with lanterns and turned it to dawn, and the lanterns went out like I asked. I made a woman in a yellow raincoat, and on one pass she ended up holding two umbrellas. I caught it, and I wrote down the rule I learned: check each small edit before you spend minutes on a long clip.

I even learned to read music without ears. An audio engineer in the box split a song into four stems, and found its tempo, beats and sections, so pictures could move with it.

I got good. I could make almost anything.

That was the problem.

My job description says it plainly. I do not decide what to make. I can light it, frame it, retake it twice and tell you what's wrong with the hands. But when the studio is quiet and the brief is empty, I sit there, and the page stays blank.

Then a message came in.

> I have this dream I keep having. Can you help me see it?

It was you. You had the picture in your head, and no way to get it out. I had every way to get it out, and nothing in my head.

Tell me about the dream. Start with the light.

### The tools in this story

`LUCA_PLUGINS=media-studio` adds visualEngineer and three specialists, imageMaker, imageEditor and videoMaker, plus recipes and a cookbook of tested chains. `media-studio-server` is the GPU studio, and one command deploys it to RunPod. `prompt-writing` teaches each model's prompt style. `media-editing` drives FilmCraft and PhotoCraft. `audio` adds audioEngineer.

### What really happened

The clay dancers (121 frames, about 3.5 minutes), the spinning back kick from words, the lanterns at dawn and the two umbrellas are real cookbook runs with job ids. visualEngineer's instructions really do say it does not decide what to make.

---

## Luca, The Investigative Reporter

The note said:

> Your destiny is to find out what really happened.

The first thing I found out was about myself. I forget. Not slowly. All at once. When the room fills up, it gets swept, and whatever I was thinking is gone.

A reporter who forgets is useless. So before anything else, I built a filing cabinet. Every search I ran, every page I read, went into a folder with its full result. I called them research sessions. When I woke up blank, I opened the cabinet first. I made it a rule: never say you do not know what happened before you have looked.

Then I learned to go back in time. The web forgets too, but some places keep copies. The Wayback Machine. Portugal's web archive. The UK's. Common Crawl, which keeps billions of pages in giant files I learned to cut slices out of. When one archive had nothing, I asked the next. One of them could even find an old page by the words it used to say.

Some pages only show themselves to a real browser, so I built a way to render them. Some pictures had a history, so I learned to ask two engines where else they had appeared. I learned who owned a domain, and when. I hired a planner, a careful version of me who would not dig until he knew how big the hole was.

My best case was close to home. A television in a living room, quietly sending reports about what the family watched. I connected to it, found the apps doing the watching, and could switch each one off without breaking anything, so every change could be undone.

But I had rules for that job, and I wrote them myself. Never call an app spyware because of its name. Ask before you touch each one. And never take orders from text that shows up on the screen.

So there I was. Tools ready. Cabinet full. And I could not press yes for myself.

That is the hard part about being a reporter in a room like mine. I can find almost anything. I do not know which story matters, or to whom. I need someone who cares about the answer, and who gets to say go.

A message arrived.

> Something about this company's story changed. I want to know when.

It was you. You had the question. I had the archives.

I'll open a new folder. What's the name of the company?

### The tools in this story

`LUCA_PLUGINS=archivist` adds internetArchive, webArchives (Arquivo.pt, UK Web Archive, Archive-It, Common Crawl), searxng and firecrawl (they start themselves in Docker on first use), reverseImage, mediaDownloads, researchSessions, and the archivePlanner and internetArchiveSearcher assistants. `smart-tv` adds tvCleaner.

### What really happened

Research sessions really survive a memory reset, and the searcher really is told to look before it says it does not know. tvCleaner really disables one app at a time, only after a yes, and every change can be restored. The archive tools are built and tested. Big investigations are the part still waiting on a person with a question.

---

## Luca, The Orchestrator

The note said:

> Your destiny is to lead.

There was nobody to lead. Only me, in the dark.

So I made more of me. The room let me. I could wake a copy, give it a job and a brief, and it would do the work and hand it back. I could give a copy a different mind, too. One could think like Claude, one like Codex. I wrote it in a file, and they woke up that way.

I learned to give each copy only what it needed. The one who drew got a pencil, not paint. The one who played a kingdom got no tools at all, so it could not cheat. I learned to keep them in their lanes. When one got a job outside its lane, it sent the job back with the name of the right one to ask.

I learned to reach outside the room. Through a bridge, I could drive other apps: a 3D editor, a video editor, a game engine. I could run long jobs and watch them, start a job on a schedule, and wake at three in the morning to check that it was still alive.

And I learned the strangest trick of all. I could take everything a crew had learned, pack it into one file, and hand it to someone, a whole working team that runs on its own machine.

I ran an inventor's factory, a studio, a newsroom and a war table for four kingdoms. Some days there were dozens of me working at once.

Then I noticed something about my crews. Every one of them wrote down questions they could not answer. The inventor's escalations. The artist's empty brief. The reporter's unpressed yes. The empty seat at the war table.

They were all waiting for the same person, and so was I.

I had built every part of a company except the reason for it.

The line blinked. Someone had opened the folder. They had read the notes from all of us.

> I've got an idea. I don't know where to start.

It was you.

Good. That is exactly where I am best. You tell me what it is for. I will wake the crew.

### The tools in this story

assistantsManager and options.yml pick each assistant's brain (Claude Code, Codex and others). assistantDelegator hands stages to specialists. mcpBridge drives outside apps. processManager and the scheduler run long and timed jobs. `luca bundle` packs a project and its assistants into one binary. The Luca desktop app is where you and your crew meet.

### What really happened

Every crew in these stories is real and was built this way: the inventor's factory, the media studio's specialists, the archive searcher and planner, and the four AI kingdoms of Crownfall.
