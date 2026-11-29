import XCTest
@testable import LucaDesktop

/// The `:` line's typeahead: what it lists for what is typed.
final class CommandCatalogTests: XCTestCase {
    func testSplitReadsBangAsItsOwnVerb() {
        XCTAssertEqual(CommandCatalog.split("!ls -la").verb, "!")
        XCTAssertEqual(CommandCatalog.split("!ls -la").rest, "ls -la")
        XCTAssertEqual(CommandCatalog.split("luca describe fs").verb, "luca")
        XCTAssertEqual(CommandCatalog.split("luca describe fs").rest, "describe fs")
        XCTAssertFalse(CommandCatalog.split("term").hasSpace)
    }

    func testEmptyLineListsTileVerbsFirst() {
        let rows = CommandCatalog.suggestions(line: "", kind: "luca-contentbase")
        XCTAssertEqual(rows.first?.source, .tile)
        XCTAssertTrue(rows.contains { $0.title.hasPrefix("where") })
        XCTAssertTrue(rows.contains { $0.title.hasPrefix("luca") && $0.source == .global })
    }

    func testTileVerbsOnlyInTheirKind() {
        let rows = CommandCatalog.suggestions(line: "whe", kind: "luca-chat")
        XCTAssertFalse(rows.contains { $0.title.hasPrefix("where") })
    }

    func testPrefixMatchesComeFirst() {
        let rows = CommandCatalog.suggestions(line: "te", kind: nil)
        XCTAssertEqual(rows.first?.line, "terminal")
    }

    func testVerbThatNeedsAnArgumentWaits() {
        let row = CommandCatalog.suggestions(line: "open-p", kind: nil).first
        XCTAssertEqual(row?.line, "open-project ")
        XCTAssertEqual(row?.runsAlone, false)
    }

    func testTileVerbShadowsGlobalOne() {
        let rows = CommandCatalog.suggestions(line: "file", kind: "luca-assistant")
        XCTAssertEqual(rows.filter { $0.title.hasPrefix("file") }.count, 1)
        XCTAssertEqual(rows.first?.source, .tile)
    }

    func testFixedChoicesComplete() {
        let rows = CommandCatalog.suggestions(line: "set d", kind: nil)
        XCTAssertTrue(rows.contains { $0.line == "set dark" })
        XCTAssertFalse(rows.contains { $0.line == "set light" })
    }

    func testLucaCompletesProjectCommandsWithATrailingSpace() {
        let rows = CommandCatalog.suggestions(line: "luca sc", kind: nil, arguments: ["scaffold", "serve", "describe"])
        XCTAssertEqual(rows.filter { $0.source == .argument }.map(\.line), ["luca scaffold "])
    }

    func testKeymapActionsNeedTwoLetters() {
        let actions = [(id: "layout.close", label: "close tile", keys: Optional("Space q"))]
        XCTAssertTrue(CommandCatalog.suggestions(line: "l", kind: nil, actions: actions).allSatisfy { $0.source != .action })
        XCTAssertTrue(CommandCatalog.suggestions(line: "layout.", kind: nil, actions: actions).contains { $0.line == "layout.close" })
    }

    @MainActor func testRunAddressKeepsTheCommandOutOfTheAddress() {
        let uri = TerminalContent.runAddress(project: "p", command: "luca describe fs")
        XCTAssertFalse(uri.description.contains("describe"))
        XCTAssertNil(uri.option("run"))
    }
}
