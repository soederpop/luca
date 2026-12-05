import XCTest
@testable import LucaDesktop

final class HiddenTileTests: XCTestCase {
    let screen = CGRect(x: 0, y: 0, width: 1800, height: 1000)
    let gap: CGFloat = 6

    /// Three tiles side by side: A | B | C.
    private func row(organized: Bool) -> (Workspace, UUID, UUID, UUID) {
        var ws = Workspace()
        let a = UUID(), b = UUID(), c = UUID()
        ws.add(a, frame: CGRect(x: 0, y: 0, width: 580, height: 1000))
        ws.add(b, frame: CGRect(x: 600, y: 0, width: 580, height: 1000))
        ws.add(c, frame: CGRect(x: 1200, y: 0, width: 580, height: 1000))
        if organized { ws.toggleMode(in: screen, gap: gap) }
        return (ws, a, b, c)
    }

    func testAHiddenTileIsNotDrawnAndTheRestTakeItsSpace() {
        var (ws, a, b, c) = row(organized: true)
        let before = ws.frames
        ws.hide(b)
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(Set(ws.visibleTiles()), [a, c])
        XCTAssertTrue(ws.tiles.contains(b), "the tile stays open")
        XCTAssertEqual(ws.frames[a]!.maxX + gap, ws.frames[c]!.minX, accuracy: 1, "A and C share the row")

        XCTAssertEqual(ws.showHidden(), [b])
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(Set(ws.visibleTiles()), [a, b, c])
        XCTAssertEqual(ws.frames, before, "every tile is back in its slot")
    }

    func testFocusLeavesAHiddenTile() {
        var (ws, a, b, c) = row(organized: false)
        XCTAssertEqual(ws.focused, c)
        ws.hide(c)
        XCTAssertEqual(ws.focused, b)
        ws.hide(b)
        ws.hide(a)
        XCTAssertNil(ws.focused)
        XCTAssertEqual(ws.hiddenNote, "3 HIDDEN")
        XCTAssertEqual(ws.visibleTiles(), [])
        XCTAssertEqual(ws.showHidden(), [a, b, c])
        XCTAssertNil(ws.hiddenNote, "the status line says nothing when all tiles show")
    }

    func testAFreeTileKeepsItsFrameWhileHidden() {
        var (ws, a, b, _) = row(organized: false)
        let frame = ws.frames[a]
        ws.hide(a)
        XCTAssertFalse(ws.visibleTiles().contains(a))
        XCTAssertEqual(ws.frames[b]!.minX, 600, "free tiles do not move")
        ws.showHidden()
        XCTAssertEqual(ws.frames[a], frame)
    }

    func testHidingAZoomedTileEndsTheZoom() {
        var (ws, a, _, c) = row(organized: false)
        let frame = ws.frames[c]
        ws.toggleZoom(c, in: screen, gap: gap)
        ws.hide(c)
        XCTAssertNil(ws.zoomed)
        XCTAssertEqual(ws.frames[c], frame, "it comes back at the size it had before the zoom")
        XCTAssertEqual(Set(ws.visibleTiles()).contains(a), true)
    }

    func testClosingATileNeverFocusesAHiddenOne() {
        var (ws, a, b, c) = row(organized: true)
        ws.hide(b)
        ws.focused = c
        ws.remove(c)
        XCTAssertEqual(ws.focused, a)
        XCTAssertFalse(ws.hidden.contains(c))
    }

    func testHiddenTilesSurviveASave() throws {
        var (ws, _, b, _) = row(organized: true)
        ws.hide(b)
        let back = try JSONDecoder().decode(Workspace.self, from: JSONEncoder().encode(ws))
        XCTAssertEqual(back.hidden, [b])
    }

    func testTheKeysAndCommandsAreThere() {
        let map = Keymap.merged(defaults: KeymapFile(parsing: DefaultKeymap.yaml), user: nil)
        XCTAssertNotNil(map.keyLabel(for: "layout.hide"))
        XCTAssertNotNil(map.keyLabel(for: "layout.unhide"))
        XCTAssertTrue(CommandCatalog.global.contains { $0.answers("hide") })
        XCTAssertTrue(CommandCatalog.global.contains { $0.answers("show") })
    }
}
