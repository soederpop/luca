import XCTest
@testable import LucaDesktop

final class ChatServicesTests: XCTestCase {
    private let json = """
    {"instances":[{"key":"k1-aaaa","title":"chat :4410","status":"listening","port":4410,"host":"127.0.0.1","url":"http://127.0.0.1:4410",
                   "wsUrl":"ws://127.0.0.1:4410/api/chat/ws","healthUrl":"http://127.0.0.1:4410/api/chat/health",
                   "exampleUrl":"http://127.0.0.1:4410/",
                   "assistants":["alpha","beta"],"defaultAssistant":"beta","isolation":"inline","hasToken":false,
                   "sessions":2,"connections":1,"runningTurns":1,"error":null,"startedAt":1},
                  {"key":"k2-bbbb","title":"chat","status":"failed","port":null,"host":"127.0.0.1","url":null,"wsUrl":null,"healthUrl":null,
                   "assistants":["gamma"],"defaultAssistant":"gamma","isolation":"process","hasToken":true,
                   "sessions":0,"connections":0,"runningTurns":0,"error":"Port 80 is taken","startedAt":2}],
     "isolations":["process","inline"],"defaultIsolation":"process","notice":null,"text":"1 listening"}
    """

    private let sessionsJson = """
    {"key":"k1-aaaa","title":"chat :4410","text":"2 sessions, 1 running",
     "sessions":[{"sessionId":"s1","assistant":"alpha","status":"running","subscribers":2},
                 {"sessionId":"s2","assistant":"beta","status":"idle","subscribers":0}]}
    """

    private func view() throws -> WorkbenchChatServices {
        try JSONDecoder().decode(WorkbenchChatServices.self, from: Data(json.utf8))
    }

    func testDecodesTheHostsView() throws {
        let v = try view()
        XCTAssertEqual(v.instances.count, 2)
        XCTAssertEqual(v.instances[0].wsUrl, "ws://127.0.0.1:4410/api/chat/ws")
        XCTAssertEqual(v.instances[0].exampleUrl, "http://127.0.0.1:4410/")
        // A host from before the example page sends no such field.
        XCTAssertNil(v.instances[1].exampleUrl)
        XCTAssertEqual(v.instances[0].assistants, ["alpha", "beta"])
        XCTAssertEqual(v.instances[0].defaultAssistant, "beta")
        XCTAssertEqual(v.instances[0].runningTurns, 1)
        XCTAssertFalse(v.instances[0].hasToken)
        XCTAssertNil(v.instances[1].port)
        XCTAssertNil(v.instances[1].url)
        XCTAssertTrue(v.instances[1].hasToken)
        XCTAssertEqual(v.instances[1].error, "Port 80 is taken")
        XCTAssertEqual(v.defaultIsolation, "process")
        XCTAssertNil(v.notice)

        let s = try JSONDecoder().decode(WorkbenchChatServiceSessions.self, from: Data(sessionsJson.utf8))
        XCTAssertEqual(s.sessions.map(\.sessionId), ["s1", "s2"])
        XCTAssertEqual(s.sessions[0].status, "running")
        XCTAssertEqual(s.sessions[0].subscribers, 2)
        XCTAssertEqual(s.text, "2 sessions, 1 running")
    }

    func testStopFindsAnInstanceByPortOrKey() throws {
        let rows = try view().instances
        XCTAssertEqual(ChatServicesContent.match("4410", in: rows)?.key, "k1-aaaa")
        XCTAssertEqual(ChatServicesContent.match(":4410", in: rows)?.key, "k1-aaaa")
        XCTAssertEqual(ChatServicesContent.match("k2-bbbb", in: rows)?.key, "k2-bbbb")
        XCTAssertEqual(ChatServicesContent.match("k2", in: rows)?.key, "k2-bbbb")
        // The start of two keys names neither.
        XCTAssertNil(ChatServicesContent.match("k", in: rows))
        XCTAssertNil(ChatServicesContent.match("4411", in: rows))
        XCTAssertNil(ChatServicesContent.match("", in: rows))
    }

    func testStartLine() {
        XCTAssertEqual(ChatServicesContent.startLine(""), .ask)
        XCTAssertEqual(ChatServicesContent.startLine("alpha"),
                       .start(WorkbenchChatServiceStart(assistants: ["alpha"], defaultAssistant: "alpha")))
        XCTAssertEqual(ChatServicesContent.startLine("alpha, beta alpha default=beta port=4500 token=s3 isolation=inline"),
                       .start(WorkbenchChatServiceStart(assistants: ["alpha", "beta"], defaultAssistant: "beta", port: 4500, token: "s3", isolation: "inline")))
        XCTAssertEqual(ChatServicesContent.startLine("port=4500"), .problem("Name at least one assistant"))
        XCTAssertEqual(ChatServicesContent.startLine("alpha port=x"), .problem("The port is a number from 1 to 65535"))
        XCTAssertEqual(ChatServicesContent.startLine("alpha isolation=jail"), .problem("isolation is inline or process"))
        XCTAssertEqual(ChatServicesContent.startLine("alpha default=beta"), .problem("The default beta is not one of alpha"))
        guard case .problem = ChatServicesContent.startLine("alpha speed=9") else { return XCTFail("an unknown name is a problem") }
    }

    func testStartBodyLeavesOutWhatTheHostPicks() throws {
        let bare = WorkbenchChatServiceStart(assistants: ["alpha"], defaultAssistant: "alpha")
        let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(bare)) as? [String: Any]
        XCTAssertEqual(sent?["isolation"] as? String, "process")
        XCTAssertEqual(sent?["assistants"] as? [String], ["alpha"])
        XCTAssertNil(sent?["port"])
        XCTAssertNil(sent?["token"])
        XCTAssertEqual(ChatServicesContent.summary(bare), "alpha · a free port · process · no token")
        let full = WorkbenchChatServiceStart(assistants: ["alpha", "beta"], defaultAssistant: "beta", port: 4500, token: "s3", isolation: "inline")
        // The token's value is never shown.
        XCTAssertEqual(ChatServicesContent.summary(full), "alpha, beta · default beta · port 4500 · inline · token set")
    }

    func testAddressAndKeys() {
        XCTAssertEqual(TileURI("luca://shop/chat-services")?.kindKey, "luca-chat-services")
        XCTAssertEqual(ChatServicesContent.kind.id, "luca-chat-services")
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertEqual(map.binding(for: "luca.chatServices")?.scope, .leader)
        for action in ["lucaChatServices.down", "lucaChatServices.up", "lucaChatServices.start", "lucaChatServices.stop", "lucaChatServices.copy",
                       "lucaChatServices.copyWs", "lucaChatServices.sessions", "lucaChatServices.reload", "lucaChatServices.restart"] {
            XCTAssertEqual(map.binding(for: action)?.kind, "luca-chat-services", action)
        }
    }

    func testEveryVerbIsInTheCatalog() {
        for verb in ["start", "stop", "copy", "sessions"] {
            XCTAssertNotNil(CommandCatalog.verb(verb, kind: "luca-chat-services"), verb)
        }
        XCTAssertTrue(PaletteModel.projectTools.contains { $0.tool == "chat-services" })
    }
}
