import XCTest
@testable import LucaDesktop

final class DocsAndChatTests: XCTestCase {
    private let docsJSON = """
    {"rootPath":"/p/docs","rootDisplay":"p/docs","notice":null,"error":null,"count":3,
     "stacks":[
      {"id":"Note","title":"Note","slot":0,"count":2,"cards":[
        {"id":"notes/first","title":"The first note","subtitle":"notes/first","preview":"Body.","badge":"draft","address":"doc/notes/first"},
        {"id":"notes/b c","title":"Spaces","subtitle":"notes/b c","preview":"","badge":"","address":"doc/notes/b c"}]},
      {"id":"Base","title":"Other","slot":-1,"count":1,"cards":[
        {"id":"README","title":"Readme","subtitle":"README","preview":"Loose.","badge":"","address":"doc/README"}]}]}
    """

    func testDocsStacksWearTheirModelColorAndOpenDocTiles() throws {
        let reply = try JSONDecoder().decode(WorkbenchDocs.self, from: Data(docsJSON.utf8))
        let stacks = LucaDocsContent.indexStacks(reply, project: "notes")
        XCTAssertEqual(stacks.map(\.id), ["Note", "Base"])
        XCTAssertEqual(stacks.map(\.title), ["Note", "Other"])
        XCTAssertEqual(stacks.map(\.tone), ["slot:0", "slot:-1"])
        let first = stacks[0].cards[0]
        XCTAssertEqual(first.uri.description, "luca://notes/doc/notes/first")
        XCTAssertEqual(first.uri.kindKey, "luca-doc")
        XCTAssertEqual(first.badge, "draft")
        XCTAssertNil(stacks[0].cards[1].badge)
        XCTAssertNil(stacks[0].cards[1].preview)
        // An id with a space survives the address round trip.
        let spaced = stacks[0].cards[1].uri
        XCTAssertEqual(TileURI(spaced.description)?.id, "notes/b c")
    }

    func testModelFilesStackOpensTheContentbaseTile() throws {
        let json = """
        {"rootDisplay":"p/docs","notice":null,"error":null,"count":0,
         "stacks":[{"id":"@models","title":"Models","slot":-1,"count":1,"tone":"kind:docs","cards":[
           {"id":"models/customer","title":"Customer","subtitle":"models/customer","preview":"","badge":"","address":"doc/models/customer","model":"Customer"}]}]}
        """
        let reply = try JSONDecoder().decode(WorkbenchDocs.self, from: Data(json.utf8))
        XCTAssertTrue(reply.stacks[0].isModelFiles)
        let stacks = LucaDocsContent.indexStacks(reply, project: "notes")
        XCTAssertEqual(stacks.map(\.tone), ["kind:docs"])
        let card = stacks[0].cards[0]
        XCTAssertEqual(card.uri.kindKey, "luca-contentbase")
        XCTAssertEqual(card.uri.option("model"), "Customer")
    }

    func testModelsAndADocDecode() throws {
        let models = """
        {"rootDisplay":"p/docs","notice":null,"error":null,"models":[
          {"name":"Note","prefix":"notes","description":"Short notes","count":2,"slot":0,
           "fields":[{"name":"status","kind":"enum","typeText":"enum(draft, done)","required":false,"default":"draft","description":null,"options":["draft","done"]}],
           "sections":[],"relationships":[]}]}
        """
        let m = try JSONDecoder().decode(WorkbenchModels.self, from: Data(models.utf8))
        XCTAssertEqual(m.models[0].fields[0].options, ["draft", "done"])
        XCTAssertEqual(m.models[0].fields[0].default, "draft")
        let doc = """
        {"id":"notes/crlf","model":"Note","slot":0,"title":"T","path":"/p/docs/notes/crlf.md","pathDisplay":"p/docs/notes/crlf.md",
         "file":"---\\ntitle: T\\n---\\r\\n\\r\\nBody\\r\\n","digest":"abc","size":24,"sizeText":"24 B",
         "fields":[{"name":"title","kind":"string","typeText":"string","value":"T","items":[],"extra":false,"required":true,"description":null},
                   {"name":"tags","kind":"array","typeText":"string[]","value":null,"items":[],"extra":false,"required":false,"description":null}]}
        """
        let d = try JSONDecoder().decode(WorkbenchDoc.self, from: Data(doc.utf8))
        XCTAssertEqual(d.file, "---\ntitle: T\n---\r\n\r\nBody\r\n")
        XCTAssertNil(d.fields[1].value)
    }

    private func doc(_ file: String, digest: String) -> WorkbenchDoc {
        WorkbenchDoc(id: "notes/x", model: "Note", slot: 0, title: "X", path: "/p/x.md", pathDisplay: "x.md",
                     file: file, digest: digest, size: file.utf8.count, sizeText: "", fields: [])
    }

    @MainActor func testTheDocBufferKeepsTheFileByteExactOutsideAnEdit() {
        let crlf = "---\ntitle: T\n---\r\n\r\n# T\r\n\r\nBody line.\r\n"
        let buffer = WorkbenchDocBuffer()
        buffer.take(doc(crlf, digest: "d1"))
        XCTAssertFalse(buffer.dirty)
        XCTAssertEqual(buffer.raw, crlf)
        XCTAssertEqual(buffer.text.frontmatter, "---\ntitle: T\n---\r\n\r\n")
        buffer.setBody(buffer.body.replacingOccurrences(of: "Body line.", with: "Body line, edited."))
        XCTAssertTrue(buffer.dirty)
        XCTAssertEqual(Array(buffer.raw.utf8), Array(crlf.replacingOccurrences(of: "Body line.", with: "Body line, edited.").utf8))
        XCTAssertTrue(buffer.replaceFirst("title: T", with: "title: U"))
        XCTAssertFalse(buffer.replaceFirst("not there", with: "x"))
        XCTAssertTrue(buffer.raw.hasPrefix("---\ntitle: U\n---\r\n"))
        buffer.saved(buffer.raw, digest: "d2")
        XCTAssertFalse(buffer.dirty)
        XCTAssertEqual(buffer.digest, "d2")
    }

    @MainActor func testADirtyBufferShowsAConflictWhenTheFileMoves() {
        let buffer = WorkbenchDocBuffer()
        buffer.take(doc("a\n", digest: "d1"))
        buffer.setRaw("mine\n")
        // The same file again: no conflict, the edit stays.
        buffer.take(doc("a\n", digest: "d1"))
        XCTAssertNil(buffer.conflict)
        XCTAssertEqual(buffer.raw, "mine\n")
        // The file changed on disk.
        buffer.take(doc("theirs\n", digest: "d2"))
        XCTAssertEqual(buffer.conflict?.digest, "d2")
        buffer.keepMine()
        XCTAssertNil(buffer.conflict)
        XCTAssertEqual(buffer.digest, "d2")
        XCTAssertEqual(buffer.raw, "mine\n")
        buffer.take(doc("again\n", digest: "d3"))
        buffer.takeTheirs()
        XCTAssertEqual(buffer.raw, "again\n")
        XCTAssertFalse(buffer.dirty)
    }

    private let assistantsJSON = """
    {"notice":null,"historyDir":"~/.cache/luca/disk-cache-x","assistants":[
      {"id":"helper","name":"helper","description":"Adds numbers","model":"m","provider":"local","modelText":"local · m","toolCount":1,"tools":["add"],
       "source":"project","folder":"/p/assistants/helper","folderDisplay":"p/assistants/helper","conversationCount":2,"lastText":"today 14:02","slot":0,"error":null},
      {"id":"writer","name":"writer","description":"","model":null,"provider":null,"modelText":"default model","toolCount":0,"tools":[],
       "source":"project","folder":"","folderDisplay":"","conversationCount":0,"lastText":"","slot":1,"error":null}],
     "recent":[{"conversationId":"desk-20261125-abc","thread":"helper:h:desk-20261125-abc","assistant":"helper","title":"add 2 and 3","messageCount":4,
       "updatedAt":"2026-11-25T14:02:00Z","updatedText":"today 14:02"}]}
    """

    func testAssistantsAndRecentConversationsAreStacks() throws {
        let reply = try JSONDecoder().decode(WorkbenchAssistants.self, from: Data(assistantsJSON.utf8))
        let stacks = AssistantsContent.indexStacks(reply, project: "notes")
        XCTAssertEqual(stacks.map(\.id), ["assistants", "recent"])
        let helper = stacks[0].cards[0]
        XCTAssertEqual(helper.title, "helper")
        XCTAssertEqual(helper.subtitle, "local · m")
        XCTAssertEqual(helper.badge, "1 tool")
        XCTAssertEqual(helper.tone, "slot:0")
        XCTAssertEqual(helper.uri.description, "luca://notes/chat/new?assistant=helper")
        XCTAssertTrue(helper.preview?.contains("Tools: add") ?? false)
        XCTAssertTrue(helper.preview?.contains("2 conversations · last today 14:02") ?? false)
        XCTAssertTrue(stacks[0].cards[1].preview?.contains("No conversations yet") ?? false)
        let recent = stacks[1].cards[0]
        XCTAssertEqual(recent.uri.kindKey, "luca-chat")
        XCTAssertEqual(recent.uri.id, "desk-20261125-abc")
        XCTAssertEqual(recent.uri.option("assistant"), "helper")
        XCTAssertEqual(recent.tone, "slot:0")
        XCTAssertEqual(recent.subtitle, "helper · today 14:02")
        let of = AssistantsContent.assistantOf(reply)
        XCTAssertEqual(of[recent.id], "helper")
        XCTAssertEqual(of["assistant:writer"], "writer")
    }

    func testRecipeAssistantsAreNeverListed() throws {
        // An old host can still send a guide or a manual in the assistants list.
        let json = assistantsJSON
            .replacingOccurrences(of: "\"name\":\"writer\"", with: "\"name\":\"guide:onboarding\"")
            .replacingOccurrences(of: "\"assistant\":\"helper\"", with: "\"assistant\":\"manual:todo-api\"")
        let reply = try JSONDecoder().decode(WorkbenchAssistants.self, from: Data(json.utf8))
        let stacks = AssistantsContent.indexStacks(reply, project: "notes")
        XCTAssertEqual(stacks[0].cards.map(\.title), ["helper"])
        XCTAssertTrue(stacks[1].cards.isEmpty)
        XCTAssertEqual(WorkbenchChat.shownName("manual:todo-api"), "recipe todo-api")
        XCTAssertEqual(WorkbenchChat.shownName("guide:onboarding"), "walkthrough onboarding")
        XCTAssertEqual(WorkbenchChat.shownName("lucaArchitect"), "lucaArchitect")
    }

    func testRecipesTile() throws {
        let json = """
        {"recipes":[
          {"id":"todo-api","assistant":"manual:todo-api","title":"A to-do API","description":"Routes and a page.","steps":5,"pieces":6,"file":"/x/todo-api.md",
           "started":[{"conversationId":"c2","title":"New conversation","messageCount":4,"updatedAt":"2026-12-02T10:00:00Z","updatedText":"today 10:00"},
                      {"conversationId":"c1","title":"First try","messageCount":9,"updatedAt":"2026-12-01T10:00:00Z","updatedText":"yesterday"}]},
          {"id":"tidy","assistant":"manual:tidy","title":"Tidy a folder","description":"","steps":1,"pieces":1,"file":"/x/tidy.md","started":[]}],
         "walkthroughs":[{"id":"onboarding","assistant":"guide:onboarding","title":"Welcome tour","description":"Two tracks.","file":"/x/onboarding.yml","started":[]}],
         "errors":[{"file":"/x/manuals/bad.md","error":"no steps"},{"file":"/x/manuals/worse.md","error":"no title"}]}
        """
        let reply = try JSONDecoder().decode(WorkbenchRecipes.self, from: Data(json.utf8))
        let stacks = RecipesContent.indexStacks(reply, project: "notes")
        XCTAssertEqual(stacks.map(\.id), ["recipes", "builds", "walkthroughs"])
        let started = stacks[0].cards[0]
        XCTAssertEqual(started.title, "A to-do API")
        XCTAssertEqual(started.subtitle, "5 steps · 6 pieces")
        XCTAssertEqual(started.badge, "started")
        // Enter goes on with the newest build.
        XCTAssertEqual(started.uri.id, "c2")
        XCTAssertEqual(started.uri.option("assistant"), "manual:todo-api")
        let fresh = stacks[0].cards[1]
        XCTAssertEqual(fresh.subtitle, "1 step · 1 piece")
        XCTAssertNil(fresh.badge)
        XCTAssertEqual(fresh.uri.id, "new")
        XCTAssertEqual(stacks[1].cards.map(\.uri.id), ["c2", "c1"])
        XCTAssertEqual(stacks[1].cards[1].preview, "First try")
        XCTAssertEqual(stacks[2].cards[0].title, "Welcome tour")
        XCTAssertEqual(stacks[2].cards[0].uri.option("assistant"), "guide:onboarding")
        // No card shows the assistant's name.
        for card in stacks.flatMap(\.cards) {
            XCTAssertFalse(([card.title, card.subtitle ?? "", card.preview ?? ""].joined()).contains("manual:"), card.id)
        }
        XCTAssertEqual(RecipesContent.assistantOf(reply)["build:todo-api|c1"], "manual:todo-api")
        XCTAssertEqual(RecipesContent.problemNote(reply), "Could not read bad.md: no steps (and 1 more)")
    }

    private func frame(_ json: String) throws -> WorkbenchEvent {
        try JSONDecoder().decode(WorkbenchEvent.self, from: Data(json.utf8))
    }

    func testChatFramesDecodeAndMoveTheTranscript() throws {
        var t = WorkbenchChatTranscript()
        t.load(WorkbenchChatView(ok: true, error: nil, assistant: "helper", conversationId: "c1", thread: "helper:h:c1", title: "x",
                                 modelText: "m", tools: ["add"], messages: [], busy: false, live: nil))
        t.begin(user: "please add")
        XCTAssertTrue(t.busy)
        XCTAssertEqual(t.live?.user, "please add")
        let c = #""assistant":"helper","conversationId":"c1","turnId":"t1""#
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":"please add","at":1}"#))
        XCTAssertEqual(t.live?.turnId, "t1")
        XCTAssertEqual(t.live?.user, "please add")
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"a1","name":"add","argsText":"{\n  \"a\": 2\n}","status":"running","resultText":null,"ms":null}}"#))
        XCTAssertEqual(t.live?.tools.map(\.status), ["running"])
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"a1","name":"add","argsText":"{}","status":"done","resultText":"5","ms":3}}"#))
        XCTAssertEqual(t.live?.tools.map(\.status), ["done"])
        XCTAssertEqual(t.live?.tools.first?.ms, 3)
        XCTAssertNil(t.live?.tools.first?.purpose, "a frame without intent decodes (older hosts)")
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"e1","name":"evalCode","argsText":"container.cwd","status":"running","resultText":null,"ms":null,"purpose":"Find the root","expectation":"a path"}}"#))
        XCTAssertEqual(t.live?.tools.last?.purpose, "Find the root")
        XCTAssertEqual(t.live?.tools.last?.expectation, "a path")
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"e1","name":"evalCode","argsText":"container.cwd","status":"done","resultText":"\"/x\"","ms":1,"purpose":"Find the root","expectation":"a path"}}"#))
        t.apply(try frame(#"{"type":"chat-delta",\#(c),"text":"The sum "}"#))
        t.apply(try frame(#"{"type":"chat-delta",\#(c),"text":"is 5."}"#))
        XCTAssertEqual(t.live?.text, "The sum is 5.")
        t.apply(try frame(#"{"type":"chat-done",\#(c),"text":"The sum is 5.","aborted":false,"ms":120}"#))
        XCTAssertFalse(t.busy)
        XCTAssertEqual(t.messages.map(\.role), ["user", "assistant"])
        XCTAssertEqual(t.messages[1].text, "The sum is 5.")
        XCTAssertEqual(t.messages[1].tools.first?.resultText, "5")
    }

    func testToolHistoryListsEveryCallInOrderAndFlagsLargeResults() throws {
        var t = WorkbenchChatTranscript()
        let big = String(repeating: "x", count: ChatToolHistory.largeResult)
        let small = WorkbenchChatTool(id: "a", name: "add", argsText: "{}", status: "done", resultText: "5", ms: 1)
        let large = WorkbenchChatTool(id: "b", name: "readFile", argsText: "{}", status: "done", resultText: big, ms: 2)
        t.load(WorkbenchChatView(ok: true, error: nil, assistant: "h", conversationId: "c1", thread: "h:x:c1", title: "x", modelText: "m", tools: [],
                                 messages: [WorkbenchChatMessage(id: "m1", role: "user", text: "hi", tools: []),
                                            WorkbenchChatMessage(id: "m2", role: "assistant", text: "ok", tools: [small, large])],
                                 busy: false, live: nil))
        let c = #""assistant":"h","conversationId":"c1","turnId":"t2""#
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":"more"}"#))
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"c","name":"ls","argsText":"{}","status":"running","resultText":null,"ms":null}}"#))
        let history = ChatToolHistory(t)
        XCTAssertEqual(history.entries.map(\.tool.id), ["a", "b", "c"])
        XCTAssertEqual(history.entries.map(\.turn), [1, 1, 2])
        XCTAssertEqual(history.entries.map(\.messageId), ["m2", "m2", nil])
        XCTAssertEqual(history.entries.map(\.isLarge), [false, true, false])
        XCTAssertEqual(history.largeCount, 1)
        XCTAssertEqual(history.totalResultSize, 1 + big.count)
        let cut = ChatToolHistory.preview(big)
        XCTAssertEqual(cut.text.count, ChatToolHistory.previewLimit)
        XCTAssertEqual(cut.hidden, big.count - ChatToolHistory.previewLimit)
        XCTAssertEqual(ChatToolHistory.preview("short").hidden, 0)
        let clipped = WorkbenchChatTool(id: "d", name: "dump", argsText: "{}", status: "done", resultText: String(repeating: "y", count: 4_000),
                                        ms: 1, resultSize: 50_000)
        XCTAssertTrue(ChatToolHistory.Entry(messageId: "m", turn: 1, tool: clipped).isLarge, "the host's full size counts, not the clip")
        XCTAssertEqual(ChatToolHistory.preview("abc", total: 10).hidden, 7)
        XCTAssertEqual(ChatToolHistory.sizeText(812), "812 chars")
        XCTAssertEqual(ChatToolHistory.sizeText(20_000), "20.0k chars")
    }

    func testAStoppedOrFailedReplyAndATurnFromElsewhere() throws {
        var t = WorkbenchChatTranscript()
        let c = #""assistant":"helper","conversationId":"c1","turnId":"t2""#
        // Another tile sent it: chat-start brings the user's message.
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":"tell a story"}"#))
        t.apply(try frame(#"{"type":"chat-delta",\#(c),"text":"Once"}"#))
        t.apply(try frame(#"{"type":"chat-done",\#(c),"text":"Once","aborted":true}"#))
        XCTAssertEqual(t.messages.map(\.role), ["user", "assistant"])
        XCTAssertEqual(t.messages[1].aborted, true)
        t.begin(user: "again")
        t.apply(try frame(#"{"type":"chat-error",\#(c),"error":"no model"}"#))
        XCTAssertEqual(t.error, "no model")
        XCTAssertFalse(t.busy)
        XCTAssertEqual(t.messages.last?.role, "user")
        t.begin(user: "x")
        t.abandon("host gone")
        XCTAssertFalse(t.busy)
        XCTAssertEqual(t.error, "host gone")
    }

    func testOpeningAConversationShowsTheReplyInFlight() throws {
        let json = """
        {"ok":true,"assistant":"helper","conversationId":"c1","thread":"helper:h:c1","title":"hi","modelText":"local · m","tools":["add"],
         "messages":[{"id":"m0","role":"user","text":"hi","tools":[]},{"id":"m1","role":"assistant","text":"Hello.","tools":[]}],
         "busy":true,"live":{"turnId":"t9","user":"more","text":"Part","tools":[]}}
        """
        let view = try JSONDecoder().decode(WorkbenchChatView.self, from: Data(json.utf8))
        var t = WorkbenchChatTranscript()
        t.load(view)
        XCTAssertEqual(t.messages.count, 2)
        XCTAssertEqual(t.live?.turnId, "t9")
        XCTAssertEqual(t.live?.text, "Part")
    }

    func testReasoningStreamsIntoTheTurnAndAHistoryFrameReplacesTheMessages() throws {
        var t = WorkbenchChatTranscript()
        let c = #""assistant":"helper","conversationId":"c1","turnId":"t3""#
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":"think"}"#))
        t.apply(try frame(#"{"type":"chat-reasoning",\#(c),"text":"Let me "}"#))
        t.apply(try frame(#"{"type":"chat-reasoning",\#(c),"text":"think."}"#))
        XCTAssertEqual(t.live?.reasoning, "Let me think.")
        t.apply(try frame(#"{"type":"chat-done",\#(c),"text":"Done.","aborted":false}"#))
        XCTAssertEqual(t.messages.last?.reasoning, "Let me think.")
        XCTAssertEqual(t.messages.last?.text, "Done.")
        // A turn that only thought still counts as a reply.
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":""}"#))
        t.apply(try frame(#"{"type":"chat-reasoning",\#(c),"text":"hmm"}"#))
        t.apply(try frame(#"{"type":"chat-done",\#(c),"text":"","aborted":false}"#))
        XCTAssertEqual(t.messages.count, 3)
        // A retry: the host's history replaces what the tile had.
        t.apply(try frame(#"{"type":"chat-error",\#(c),"error":"x"}"#))
        t.apply(try frame(#"{"type":"chat-history",\#(c),"messages":[{"id":"m0","role":"user","text":"think","tools":[]}]}"#))
        XCTAssertEqual(t.messages.map(\.text), ["think"])
        XCTAssertNil(t.error)
    }

    func testChatSettingsAndTheModelPickerDecode() throws {
        let f = try frame(#"{"type":"chat-settings","assistant":"helper","conversationId":"c1","settings":{"provider":"stub2","reasoningEffort":"high"},"routing":{"provider":"stub2","model":"other-model","reasoningEffort":"high"},"modelText":"stub2 · other-model","title":null}"#)
        XCTAssertEqual(f.settings, WorkbenchChatSettings(provider: "stub2", reasoningEffort: "high"))
        XCTAssertEqual(f.routing?.model, "other-model")
        XCTAssertEqual(f.modelText, "stub2 · other-model")
        XCTAssertFalse(f.settings?.isEmpty ?? true)
        XCTAssertTrue(WorkbenchChatSettings().isEmpty)
        let json = """
        {"settings":{},"routing":{"provider":"stub","model":"stub-model","reasoningEffort":""},"own":{"provider":"stub","model":"stub-model","text":"stub · stub-model"},
         "efforts":["minimal","low","medium","high","xhigh"],"choices":[{"provider":"openai","model":"","title":"OpenAI · gpt-5.4-mini","detail":"key set","ready":true}]}
        """
        let models = try JSONDecoder().decode(WorkbenchChatModels.self, from: Data(json.utf8))
        XCTAssertEqual(models.own.text, "stub · stub-model")
        XCTAssertEqual(models.choices.first?.provider, "openai")
        let view = try JSONDecoder().decode(WorkbenchChatView.self, from: Data(#"{"ok":true,"messages":[],"settings":{"model":"big"},"routing":{"provider":"stub","model":"big","reasoningEffort":""},"live":{"turnId":"t","user":"u","text":"","reasoning":"r","tools":[]}}"#.utf8))
        XCTAssertEqual(view.settings?.model, "big")
        XCTAssertEqual(view.live?.reasoning, "r")
        var t = WorkbenchChatTranscript()
        t.load(view)
        XCTAssertEqual(t.live?.reasoning, "r")
    }

    func testTheMessageBoxHeightFollowsADragAndTheBoxCommand() {
        let size: CGFloat = 16
        let line = ChatMessageBox.lineHeight(textSize: size)
        XCTAssertGreaterThan(line, size)
        // A drag up makes the box taller, by the points dragged.
        XCTAssertEqual(ChatMessageBox.height(start: 100, drag: -80, tile: 800, textSize: size), 180)
        // Never more than its share of the tile: the transcript stays in view.
        XCTAssertEqual(ChatMessageBox.height(start: 100, drag: -900, tile: 800, textSize: size), 480)
        // Dragged down to under two lines, the box is automatic again.
        XCTAssertEqual(ChatMessageBox.height(start: 100, drag: 90, tile: 800, textSize: size), 0)

        // A kept height is cut for a small tile; 0 stays automatic.
        XCTAssertEqual(ChatMessageBox.shown(height: 500, tile: 400), 240)
        XCTAssertEqual(ChatMessageBox.shown(height: 500, tile: 0), 500)
        XCTAssertEqual(ChatMessageBox.shown(height: 0, tile: 400), 0)

        // The text scrolls after what fits, and never sooner than in the automatic box.
        XCTAssertEqual(ChatMessageBox.maxLines(height: 0, textSize: size), ChatMessageBox.autoLines)
        XCTAssertEqual(ChatMessageBox.maxLines(height: line * 3, textSize: size), ChatMessageBox.autoLines)
        XCTAssertEqual(ChatMessageBox.maxLines(height: line * 24, textSize: size), 24)

        // :box takes lines or auto.
        XCTAssertEqual(ChatMessageBox.height(typed: "auto", textSize: size), 0)
        XCTAssertEqual(ChatMessageBox.height(typed: "1", textSize: size), 0)
        XCTAssertEqual(ChatMessageBox.height(typed: " 12 ", textSize: size), (line * 12).rounded(.up))
        XCTAssertNil(ChatMessageBox.height(typed: "tall", textSize: size))
        XCTAssertNil(ChatMessageBox.height(typed: "0", textSize: size))
        XCTAssertNotNil(CommandCatalog.verbs(kind: "luca-chat").first { $0.verb.name == "box" })
    }

    func testTheDocsAndChatKeysAreInTheDefaultKeymap() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        let byKind: [String: [String]] = [
            "luca-docs": ["lucaDocs.models", "lucaDocs.new", "lucaDocs.restart"],
            "luca-models": ["lucaModels.docs", "lucaModels.reload", "lucaModels.restart"],
            "luca-doc": ["lucaDoc.edit", "lucaDoc.rich", "lucaDoc.source", "lucaDoc.preview", "lucaDoc.fields", "lucaDoc.reload",
                         "lucaDoc.keepMine", "lucaDoc.takeTheirs", "lucaDoc.docs", "lucaDoc.chat", "lucaDoc.prompt", "lucaDoc.restart"],
            "luca-assistants": ["lucaAssistants.new", "lucaAssistants.history", "lucaAssistants.restart"],
            "luca-recipes": ["lucaRecipes.new", "lucaRecipes.restart"],
            "luca-chat": ["lucaChat.input", "lucaChat.stop", "lucaChat.history", "lucaChat.new", "lucaChat.assistants",
                          "lucaChat.reload", "lucaChat.restart", "lucaChat.next", "lucaChat.prev", "lucaChat.details",
                          "lucaChat.copyMessage", "lucaChat.set.model", "lucaChat.set.thinking", "lucaChat.set.toolOutput", "lucaChat.toolHistory",
                          "lucaChat.retry", "lucaChat.rename", "lucaChat.export", "lucaChat.clear", "lucaChat.delete"],
        ]
        for (kind, actions) in byKind {
            for action in actions {
                let binding = map.binding(for: action)
                XCTAssertNotNil(binding, action)
                XCTAssertFalse(binding?.label.isEmpty ?? true, action)
                XCTAssertEqual(binding?.kind, kind, action)
            }
        }
        for (action, spec) in [("luca.docs", "Space d"), ("luca.models", "Space D"), ("luca.assistants", "Space c"), ("luca.recipes", "Space k"), ("luca.chat", "Space n")] {
            XCTAssertEqual(map.binding(for: action)?.scope, .leader, action)
            XCTAssertEqual(map.binding(for: action)?.spec, spec, action)
        }
        XCTAssertTrue(Keymap.indexKinds.contains("luca-docs"))
        XCTAssertTrue(Keymap.indexKinds.contains("luca-assistants"))
        XCTAssertTrue(Keymap.indexKinds.contains("luca-recipes"))
        XCTAssertNil(map.binding(for: "lucaAssistants.toggleHelp"))
    }

    @MainActor func testTheKindsAreRegistered() {
        TileKinds.registerBuiltIns()
        for (tool, id) in [("docs", nil), ("models", nil), ("doc", "notes/first"), ("assistants", nil), ("recipes", nil), ("chat", "new")] as [(String, String?)] {
            XCTAssertNotNil(TileKinds.kind(for: TileURI.luca(project: "notes", tool: tool, id: id)), tool)
        }
    }

    /// A doc tile on its chat tab answers to `luca-chat+luca-doc`: chat keys
    /// win a clash, the doc's own tab keys still work.
    func testDocChatTabKeys() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        var router = KeyRouter(keymap: map)
        let both = "luca-chat+luca-doc"
        XCTAssertEqual(router.route(KeyStroke(key: "i"), kind: both), .action("lucaChat.input", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "c"), kind: both), .action("lucaDoc.chat", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "E", shift: true), kind: both), .action("lucaDoc.source", count: nil))
        XCTAssertEqual(router.route(KeyStroke(key: "i"), kind: "luca-doc"), .action("lucaDoc.edit", count: nil))
        XCTAssertNotNil(CommandCatalog.verb("say", kind: both))
        XCTAssertNotNil(CommandCatalog.verb("replace", kind: both))
    }
}
