import XCTest
@testable import LucaDesktop

final class SimpleModeTests: XCTestCase {
    private func route(_ key: String, mode: InputMode = .normal, onChat: Bool = true,
                       mod: Bool = false, shift: Bool = false, ctrl: Bool = false, cmd: Bool = false) -> SimpleKeys.Route {
        SimpleKeys.route(KeyStroke(key: key, mod: mod, shift: shift, ctrl: ctrl, cmd: cmd), mode: mode, onChat: onChat)
    }

    /// A letter with no field in focus is typing, never a tile key or the leader.
    func testLettersTypeIntoTheMessageBox() {
        XCTAssertEqual(route("h"), .type)
        XCTAssertEqual(route("h", shift: true), .type)
        XCTAssertEqual(route("Space"), .type)
        XCTAssertEqual(route(":"), .type)
        XCTAssertEqual(route("?"), .type)
        XCTAssertEqual(route("7"), .type)
    }

    func testEnterTakesTheKeyboardAndOtherNamedKeysDoNothing() {
        XCTAssertEqual(route("Enter"), .focusInput)
        XCTAssertEqual(route("Tab"), .swallow)
        XCTAssertEqual(route("Backspace"), .swallow)
        XCTAssertEqual(route("Down"), .swallow)
    }

    /// `Esc` stops a reply; it never drops the user into Normal mode.
    func testEscapeStopsInNormalAndInsert() {
        XCTAssertEqual(route("Esc"), .stop)
        XCTAssertEqual(route("Esc", mode: .insert), .stop)
        XCTAssertEqual(route("Esc", onChat: false), .stop)
    }

    /// A text field has the keyboard: the app's router lets it type.
    func testInsertModeIsLeftToTheField() {
        XCTAssertEqual(route("h", mode: .insert), .app)
        XCTAssertEqual(route("Enter", mode: .insert), .app)
    }

    /// The palette, hints and resize keep their keys, `Esc` too.
    func testOtherModesKeepTheirKeys() {
        for mode in [InputMode.command, .hint, .resize] {
            XCTAssertEqual(route("h", mode: mode), .app)
            XCTAssertEqual(route("Esc", mode: mode), .app)
        }
    }

    func testModifierKeysStayWithTheApp() {
        XCTAssertEqual(route("q", mod: true), .app)
        XCTAssertEqual(route("c", cmd: true), .app)
        XCTAssertEqual(route("c", ctrl: true), .app)
    }

    /// On a canvas the page gets the key, not the chat.
    func testKeysOnACanvasGoToThePage() {
        XCTAssertEqual(route("h", onChat: false), .pass)
        XCTAssertEqual(route("Enter", onChat: false), .pass)
    }

    func testAssistantPick() {
        XCTAssertEqual(SimpleMode.assistant(from: ["default", "lucaArchitect"]), "lucaArchitect")
        XCTAssertEqual(SimpleMode.assistant(from: ["chef"]), "chef")
        XCTAssertEqual(SimpleMode.assistant(from: ["chef", "guide:onboarding"]), "chef")
        XCTAssertNil(SimpleMode.assistant(from: ["chef", "waiter"]))
        XCTAssertNil(SimpleMode.assistant(from: ["guide:onboarding"]))
        XCTAssertNil(SimpleMode.assistant(from: []))
    }

    /// `state.json` keeps the simple chat's tile, and a file from before simple mode still reads.
    func testSavedStateKeepsTheSimpleChat() throws {
        let id = UUID()
        let uri = try XCTUnwrap(TileURI("luca://demo/chat/desk-1?assistant=lucaArchitect"))
        var ws = Workspace()
        ws.add(id, frame: CGRect(x: 0, y: 0, width: 800, height: 600))
        let saved = SavedState(current: 0, keysView: true, simple: id, tiles: [.init(id: id, uri: uri)], workspaces: [ws])
        let data = try JSONEncoder().encode(saved)
        XCTAssertEqual(try JSONDecoder().decode(SavedState.self, from: data).simple, id)

        let plain = SavedState(current: 0, keysView: true, tiles: [.init(id: id, uri: uri)], workspaces: [ws])
        let text = String(decoding: try JSONEncoder().encode(plain), as: UTF8.self)
        XCTAssertFalse(text.contains("\"simple\""))
        XCTAssertNil(try JSONDecoder().decode(SavedState.self, from: Data(text.utf8)).simple)
    }
}
