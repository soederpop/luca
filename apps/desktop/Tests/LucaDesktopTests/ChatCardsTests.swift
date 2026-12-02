import XCTest
@testable import LucaDesktop

/// Chat cards as the host sends them (`src/workbench/cards.ts`): the
/// shapes decode, a question rides on its tool through the transcript, and
/// the form collects what the host's `checkAnswer` reads.
final class ChatCardsTests: XCTestCase {
    private let c = #""assistant":"helper","conversationId":"desk-1","turnId":"t1","at":1"#

    /// An askUser question as `askUserCard` builds it and `normalizeBlocks` leaves it.
    private let question = #"""
    {"id":"card-1","title":"Which database?","chip":"Storage","status":"waiting","inline":true,"blocks":[
      {"type":"choice","id":"answer","submit":true,"other":true,"options":[
        {"value":"sqlite","label":"SQLite","recommended":true},
        {"value":"pg","label":"Postgres","detail":"A server"}]},
      {"type":"text","text":"**Recommended:** It needs no server."},
      {"type":"buttons","buttons":[{"value":"submit","label":"Send"}]}]}
    """#

    private let settled = #"""
    {"id":"card-1","title":"Which database?","chip":"Storage","status":"answered","inline":true,"answerText":"Postgres","blocks":[
      {"type":"text","text":"**Recommended:** It needs no server."},
      {"type":"status","text":"Postgres","tone":"good"}]}
    """#

    private func frame(_ json: String) throws -> WorkbenchEvent {
        try JSONDecoder().decode(WorkbenchEvent.self, from: Data(json.utf8))
    }

    private func card(_ json: String) throws -> WorkbenchChatCard {
        try JSONDecoder().decode(WorkbenchChatCard.self, from: Data(json.utf8))
    }

    func testACardDecodesBlockByBlock() throws {
        let card = try card(question)
        XCTAssertEqual(card.title, "Which database?")
        XCTAssertEqual(card.chip, "Storage")
        XCTAssertTrue(card.waits)
        XCTAssertTrue(card.isLive)
        XCTAssertEqual(card.blocks.map(\.type), ["choice", "text", "buttons"])
        XCTAssertEqual(card.blocks[0].options?.map(\.label), ["SQLite", "Postgres"])
        XCTAssertEqual(card.blocks[0].options?[1].detail, "A server")
        XCTAssertEqual(card.blocks[0].submit, true)
        XCTAssertTrue(card.blocks[0].isField)
        XCTAssertEqual(card.blocks[2].buttons?.first?.value, "submit")

        let done = try self.card(settled)
        XCTAssertFalse(done.isLive)
        XCTAssertEqual(done.answerText, "Postgres")

        // A pinned card with every other block type.
        let pinned = try self.card(#"""
        {"id":"build","title":"Building","status":"open","inline":false,"blocks":[
          {"type":"fields","rows":[{"label":"Plans","value":"3"}]},
          {"type":"status","text":"Step 2 of 3","tone":"info","progress":0.66},
          {"type":"input","id":"note","label":"Note","placeholder":"optional","secret":true,"multiline":false},
          {"type":"buttons","buttons":[{"value":"approve","label":"Approve","tone":"good"},{"value":"stop","label":"Stop","tone":"bad"}]}]}
        """#)
        XCTAssertTrue(pinned.isLive)
        XCTAssertFalse(pinned.waits)
        XCTAssertEqual(pinned.blocks[0].rows, [.init(label: "Plans", value: "3")])
        XCTAssertEqual(pinned.blocks[1].progress, 0.66)
        XCTAssertEqual(pinned.blocks[2].secret, true)
        XCTAssertEqual(pinned.blocks[3].buttons?.map(\.tone), ["good", "bad"])
    }

    func testAQuestionRidesOnItsToolThroughTheTurn() throws {
        var t = WorkbenchChatTranscript()
        t.apply(try frame(#"{"type":"chat-start",\#(c),"text":"ask me"}"#))
        // The call starts with no card; the host sends it again once the card is up.
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"a1","name":"askUser","argsText":"{}","status":"running","resultText":null,"ms":null,"card":null}}"#))
        XCTAssertNil(t.live?.tools.first?.card)
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"a1","name":"askUser","argsText":"{}","status":"running","resultText":null,"ms":null,"card":\#(question)}}"#))
        XCTAssertEqual(t.live?.tools.count, 1)
        XCTAssertEqual(t.live?.tools.first?.card?.waits, true)
        t.apply(try frame(#"{"type":"chat-tool",\#(c),"tool":{"id":"a1","name":"askUser","argsText":"{}","status":"done","resultText":"{}","ms":900,"card":\#(settled)}}"#))
        XCTAssertEqual(t.live?.tools.first?.card?.status, "answered")
        t.apply(try frame(#"{"type":"chat-done",\#(c),"text":"Postgres it is.","aborted":false,"ms":950}"#))
        // The settled card stays with the message.
        XCTAssertEqual(t.messages.last?.tools.first?.card?.answerText, "Postgres")
    }

    func testAnOpenedConversationAndTheCardFramesDecode() throws {
        let view = try JSONDecoder().decode(WorkbenchChatView.self, from: Data(#"""
        {"ok":true,"messages":[{"id":"m1","role":"assistant","text":"ok","tools":[{"id":"c1","name":"askUser","argsText":"{}","status":"done","resultText":"{}","ms":null,"card":\#(settled)}]}],
         "cards":[{"id":"build","status":"open","inline":false,"blocks":[{"type":"status","text":"Step 1"}]}],"busy":false,"live":null}
        """#.utf8))
        XCTAssertEqual(view.cards?.map(\.id), ["build"])
        XCTAssertEqual(view.messages?.first?.tools.first?.card?.status, "answered")
        // A host with no cards sends none.
        XCTAssertNil(try JSONDecoder().decode(WorkbenchChatView.self, from: Data(#"{"ok":true,"messages":[],"busy":false,"live":null}"#.utf8)).cards)

        let shown = try frame(#"{"type":"chat-card",\#(c),"card":{"id":"build","status":"open","inline":false,"blocks":[]}}"#)
        XCTAssertEqual(shown.card?.id, "build")
        XCTAssertEqual(try frame(#"{"type":"chat-card-removed",\#(c),"cardId":"build"}"#).cardId, "build")
    }

    func testTheFormCollectsPicksAndText() throws {
        let card = try card(question)
        let choice = card.blocks[0]
        var form = ChatCardForm(card)
        // A single choice starts with nothing picked, also with a recommended option.
        XCTAssertEqual(form.values(card), [:])
        form.pick(choice, "sqlite")
        form.pick(choice, "pg")
        XCTAssertEqual(form.values(card), ["answer": ["pg"]])
        XCTAssertTrue(form.isPicked(choice, "pg"))
        form.texts["answer.other"] = "  DuckDB "
        XCTAssertEqual(form.values(card), ["answer": ["pg"], "answer.other": ["DuckDB"]])
        form.clearPicks(choice)
        XCTAssertEqual(form.values(card), ["answer.other": ["DuckDB"]])

        let many = try self.card(#"""
        {"id":"m","status":"waiting","blocks":[
          {"type":"choice","id":"tags","multiple":true,"options":[{"value":"a","label":"A","recommended":true},{"value":"b","label":"B"}]},
          {"type":"input","id":"note"}]}
        """#)
        var multi = ChatCardForm(many)
        // A multiple choice starts with what the host recommends.
        XCTAssertEqual(multi.values(many), ["tags": ["a"]])
        multi.pick(many.blocks[0], "b")
        multi.pick(many.blocks[0], "a")
        multi.texts["note"] = "later"
        XCTAssertEqual(multi.values(many), ["tags": ["b"], "note": ["later"]])
        multi.pick(many.blocks[0], "b")
        multi.texts["note"] = "   "
        XCTAssertEqual(multi.values(many), [:])
    }

    func testTheAnswerKeyAndVerbsAreThere() throws {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertEqual(map.keyLabel(for: "lucaChat.answer"), "a")
        XCTAssertNotNil(CommandCatalog.verb("answer", kind: "luca-chat"))
        XCTAssertNotNil(CommandCatalog.verb("skip", kind: "luca-chat"))
    }
}
