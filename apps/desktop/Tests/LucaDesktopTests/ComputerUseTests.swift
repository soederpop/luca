import XCTest
@testable import LucaDesktop

/// Computer use (cua-driver): the AI tile's machine switch and a chat's own
/// toggle. The host does the work; these check the shapes, keys and the two
/// terminal commands.
final class ComputerUseTests: XCTestCase {
    private let ready = """
    {"enabled":true,"installed":true,"path":"~/.local/bin/cua-driver","version":"0.24.0","daemon":"running",
     "accessibility":true,"screenRecording":true,"ready":true,"status":"ready","statusText":"A chat can turn computer use on.",
     "tone":"good","fix":null,"fixText":null,"tools":"core","file":"~/.luca/store/computer-use.json"}
    """

    private func ai(_ extra: String) -> String {
        """
        {"defaultProvider":null,"defaultText":"none","providers":[],"keys":[],"local":[],"agents":[],"servers":[],
         "scannedAt":null,"configFiles":[],"envWarning":null\(extra)}
        """
    }

    func testTheAiViewCarriesComputerUse() throws {
        let view = try JSONDecoder().decode(WorkbenchAi.self, from: Data(ai(",\"computerUse\":\(ready)").utf8))
        XCTAssertEqual(view.computerUse?.enabled, true)
        XCTAssertEqual(view.computerUse?.version, "0.24.0")
        XCTAssertEqual(view.computerUse?.tone, "good")
        XCTAssertNil(view.computerUse?.fix)
    }

    func testAHostWithoutComputerUseStillDecodes() throws {
        let view = try JSONDecoder().decode(WorkbenchAi.self, from: Data(ai("").utf8))
        XCTAssertNil(view.computerUse)
    }

    func testAMissingDriverNamesItsFixAndUnknownPermissionsAreNil() throws {
        let missing = try JSONDecoder().decode(WorkbenchComputerUse.self, from: Data("""
        {"enabled":true,"installed":false,"path":"","version":"","daemon":"unknown","accessibility":null,"screenRecording":null,
         "ready":false,"status":"not installed","statusText":"cua-driver is not on this Mac.","tone":"warn",
         "fix":"cua-driver","fixText":"Install cua-driver","tools":"core","file":"~/.luca/store/computer-use.json"}
        """.utf8))
        XCTAssertNil(missing.accessibility)
        XCTAssertEqual(missing.fix, "cua-driver")
        // The fix is a start command the terminal knows, in a terminal of its own.
        XCTAssertNotNil(TerminalContent.startCommands[missing.fix ?? ""])
        let uri = TerminalContent.startAddress(project: "lab", command: missing.fix ?? "")
        XCTAssertEqual(uri.description, "luca://lab/terminal/cua-driver?run=cua-driver")
        XCTAssertEqual(uri.kindKey, "luca-terminal")
    }

    func testTheSwitchAnswerDecodes() throws {
        let change = try JSONDecoder().decode(WorkbenchComputerUseChange.self, from: Data("""
        {"ok":true,"computerUse":\(ready),"view":\(ai(",\"computerUse\":\(ready)"))}
        """.utf8))
        XCTAssertTrue(change.computerUse.ready)
        XCTAssertEqual(change.view.computerUse, change.computerUse)
    }

    func testTheTerminalInstallsWithTheDriversOwnInstallerThenAsksForPermissions() {
        let install = TerminalContent.startCommands["cua-driver"] ?? ""
        XCTAssertTrue(install.contains("https://cua.ai/driver/install.sh"))
        // Installed already: the installer does not run again.
        XCTAssertTrue(install.hasPrefix("command -v cua-driver >/dev/null ||"))
        XCTAssertTrue(install.hasSuffix("cua-driver permissions grant"))
        XCTAssertTrue((TerminalContent.startCommands["cua-permissions"] ?? "").hasSuffix("cua-driver permissions grant"))
    }

    func testAChatViewAndItsFrameCarryTheChatsOwnState() throws {
        let state = "{\"enabled\":true,\"status\":\"connected\",\"toolCount\":34,\"error\":null,\"label\":\"on · 34 tools\",\"tone\":\"good\",\"text\":\"This chat can control this Mac: 34 cua-driver tools.\"}"
        let view = try JSONDecoder().decode(WorkbenchChatView.self, from: Data("""
        {"ok":true,"assistant":"helper","conversationId":"c1","thread":"t","title":"New conversation","modelText":"stub","tools":[],
         "messages":[],"busy":false,"live":null,"computerUse":\(state)}
        """.utf8))
        XCTAssertEqual(view.computerUse?.label, "on · 34 tools")
        XCTAssertEqual(view.computerUse?.toolCount, 34)

        let frame = try JSONDecoder().decode(WorkbenchEvent.self, from: Data("""
        {"type":"chat-computer-use","assistant":"helper","conversationId":"c1","turnId":null,"at":1,"computerUse":\(state)}
        """.utf8))
        XCTAssertEqual(frame.computerUse, view.computerUse)

        // A host with no computer use sends neither.
        let old = try JSONDecoder().decode(WorkbenchChatView.self, from: Data("""
        {"ok":true,"assistant":"helper","conversationId":"c1","thread":"t","title":"x","modelText":"stub","tools":[],"messages":[],"busy":false,"live":null}
        """.utf8))
        XCTAssertNil(old.computerUse)
    }

    func testKeysAndTheCommandLineVerb() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertEqual(map.binding(for: "lucaAi.computerUse")?.kind, "luca-ai")
        XCTAssertEqual(map.binding(for: "lucaAi.computerFix")?.kind, "luca-ai")
        XCTAssertEqual(map.binding(for: "lucaChat.computerUse")?.kind, "luca-chat")
        XCTAssertNotNil(map.keyLabel(for: "lucaChat.computerUse"))
        let verbs = CommandCatalog.byKind["luca-chat"] ?? []
        XCTAssertTrue(verbs.contains { $0.name == "computer-use" && $0.aliases.contains("computer") })
    }
}
