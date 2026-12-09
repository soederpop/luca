import XCTest
@testable import LucaDesktop

/// A layout is a shape for N tiles: saving keeps the shape, loading puts a
/// workspace's own N tiles into it.
final class LayoutFileTests: XCTestCase {
    let area = CGRect(x: 0, y: 24, width: 1440, height: 876)
    let gap: CGFloat = 6

    /// Save writes the shape; parse reads the same shape back.
    private func saved(_ ws: Workspace) throws -> LayoutFile {
        let file = LayoutFile.capture(ws, name: "x", area: area)
        let loaded = try LayoutFile.parse(file.yaml, name: "x")
        XCTAssertEqual(loaded, file, "parse(yaml) == capture\n\(file.yaml)")
        XCTAssertFalse(file.yaml.contains("luca://"), "a layout names no tiles")
        return loaded
    }

    private func organized(_ ids: [UUID]) -> Workspace {
        var ws = Workspace()
        ws.mode = .organized
        ws.tree = .split(.horizontal, 0.38,
                         .split(.vertical, 0.6, .leaf(ids[0]), .leaf(ids[1])),
                         .split(.vertical, 0.5, .leaf(ids[2]), .stack([ids[3], ids[4]], active: 1)))
        ws.tiles = ids
        ws.applyTree(in: area, gap: gap)
        return ws
    }

    func testOrganizedShapeArrangesOtherTilesTheSameWay() throws {
        let ids = (0..<5).map { _ in UUID() }
        let file = try saved(organized(ids))
        XCTAssertEqual(file.count, 5)

        // Five other tiles, side by side, take the same tree in their order.
        let others = (0..<5).map { _ in UUID() }
        var flat = Workspace()
        flat.mode = .organized
        flat.tree = .split(.horizontal, 0.5, .leaf(others[0]), .split(.horizontal, 0.5, .leaf(others[1]),
                    .split(.horizontal, 0.5, .leaf(others[2]), .split(.horizontal, 0.5, .leaf(others[3]), .leaf(others[4])))))
        flat.tiles = others
        flat.groups = [[others[0], others[1]]]
        flat.focused = others[3]
        let built = try XCTUnwrap(file.arrange(LayoutFile.arranged(flat), on: flat, area: area, gap: gap))
        let expected = LayoutNode.split(.horizontal, 0.38,
                                        .split(.vertical, 0.6, .leaf(others[0]), .leaf(others[1])),
                                        .split(.vertical, 0.5, .leaf(others[2]), .stack([others[3], others[4]], active: 1)))
        XCTAssertEqual(built.tree, expected)
        XCTAssertEqual(built.groups, flat.groups, "groups stay with their tiles")
        XCTAssertEqual(built.focused, others[3], "focus stays")
    }

    func testACountThatDiffersChangesNothing() throws {
        let file = try saved(organized((0..<5).map { _ in UUID() }))
        var ws = Workspace()
        ws.mode = .organized
        let two = [UUID(), UUID()]
        ws.tree = .split(.horizontal, 0.5, .leaf(two[0]), .leaf(two[1]))
        ws.tiles = two
        XCTAssertNil(file.arrange(two, on: ws, area: area, gap: gap))
    }

    func testOrganizedFloatingTileKeepsItsFrame() throws {
        let ids = (0..<3).map { _ in UUID() }
        var ws = Workspace()
        ws.mode = .organized
        ws.tree = .split(.horizontal, 0.5, .leaf(ids[0]), .leaf(ids[1]))
        ws.tiles = ids
        ws.floating = [ids[2]]
        ws.frames[ids[2]] = CGRect(x: 300, y: 200, width: 500, height: 400)
        ws.applyTree(in: area, gap: gap)

        let file = try saved(ws)
        let built = try XCTUnwrap(file.arrange(ids, on: ws, area: area, gap: gap))
        XCTAssertEqual(built.tree, ws.tree)
        XCTAssertEqual(built.floating, [ids[2]])
        XCTAssertEqual(built.frames, ws.frames)
    }

    func testFreeShapeMovesTilesToTheFrames() throws {
        let ids = (0..<3).map { _ in UUID() }
        var ws = Workspace()
        ws.add(ids[0], frame: CGRect(x: 40, y: 300, width: 700, height: 560))
        ws.add(ids[1], frame: CGRect(x: 746, y: 300, width: 650, height: 560))
        ws.add(ids[2], frame: CGRect(x: 211, y: 37, width: 333, height: 241))
        let file = try saved(ws)
        XCTAssertEqual(file.mode, .free)

        var other = Workspace()
        let others = (0..<3).map { _ in UUID() }
        for id in others { other.add(id, frame: CGRect(x: 0, y: 0, width: 100, height: 100)) }
        let built = try XCTUnwrap(file.arrange(others, on: other, area: area, gap: gap))
        XCTAssertEqual(others.map { built.frames[$0] }, ids.map { ws.frames[$0] })
    }

    /// A hidden tile is not counted, and stays hidden.
    func testHiddenTilesAreNotCounted() throws {
        let ids = (0..<3).map { _ in UUID() }
        var ws = Workspace()
        ws.mode = .organized
        ws.tree = .split(.horizontal, 0.5, .leaf(ids[0]), .split(.vertical, 0.5, .leaf(ids[1]), .leaf(ids[2])))
        ws.tiles = ids
        ws.hidden = [ids[2]]
        ws.applyTree(in: area, gap: gap)
        XCTAssertEqual(LayoutFile.arranged(ws), [ids[0], ids[1]])
        XCTAssertEqual(try saved(ws).count, 2)

        let side = try LayoutFile.parse("mode: organized\nroot:\n  split: vertical\n  children:\n    - slot\n    - slot\n")
        let built = try XCTUnwrap(side.arrange(LayoutFile.arranged(ws), on: ws, area: area, gap: gap))
        XCTAssertEqual(built.tree, .split(.vertical, 0.5, .leaf(ids[0]), .leaf(ids[1])))
        XCTAssertEqual(built.hidden, [ids[2]])
        XCTAssertTrue(built.tiles.contains(ids[2]))
    }

    func testFramesAreFractionsFromTheTopLeft() {
        let top = CGRect(x: area.minX, y: area.maxY - 100, width: area.width / 2, height: 100)
        let f = LayoutFile.fraction(top, of: area)
        XCTAssertEqual(f[0], 0)
        XCTAssertEqual(f[1], 0)
        XCTAssertEqual(f[2], 0.5)
        XCTAssertEqual(LayoutFile.rect(f, in: area), top)
    }

    /// Files from before named tiles, params and groups. The shape loads.
    func testAnOldFileWithAddressesLoadsAsAShape() throws {
        let old = """
        mode: organized
        name: project-cockpit
        params: [project, doc]
        root:
          split: horizontal
          ratio: 0.38
          children:
            - group:
                split: vertical
                ratio: 0.6
                children:
                  - tile: luca://{project}/chat/new?assistant=helper
                  - tile: luca://{project}/console
            - split: vertical
              ratio: 0.5
              children:
                - tile: luca://{project}/project
                - stack:
                    - tile: luca://{project}/doc/{doc}?view=rich
                    - tile: luca://{project}/terminal
        """
        let file = try LayoutFile.parse(old)
        XCTAssertEqual(file.count, 5)
        XCTAssertEqual(file.root, .split(.horizontal, 0.38,
                                         .split(.vertical, 0.6, .slot, .slot),
                                         .split(.vertical, 0.5, .slot, .stack(2, active: 0))))
        let freeOld = try LayoutFile.parse("mode: free\ntiles:\n  - tile: luca://a/ideas\n    frame: [0, 0, 0.5, 1]\n    group: 1\n")
        XCTAssertEqual(freeOld.tiles, [[0, 0, 0.5, 1]])
    }

    func testBrokenFilesThrow() {
        let broken = [
            "mode: organized\nroot:\n  split: horizontal\n  children:\n    - slot\n",
            "mode: organized\nroot: [unclosed\n",
            "mode: sideways\nroot: slot\n",
            "mode: free\ntiles:\n  - frame: [0, 0, 0.5]\n",
            "mode: organized\nroot:\n  split: horizontal\n  ratio: 1.5\n  children:\n    - slot\n    - slot\n",
            "mode: organized\nroot:\n  stack: 0\n",
            "mode: organized\n",
            "- just a list\n",
        ]
        for text in broken {
            XCTAssertThrowsError(try LayoutFile.parse(text), text)
        }
    }

    func testScalarsQuoteWhenYAMLWouldMisread() {
        XCTAssertEqual(LayoutFile.scalar("cockpit"), "cockpit")
        XCTAssertEqual(LayoutFile.scalar("yes"), "\"yes\"")
        XCTAssertEqual(LayoutFile.scalar("a: b"), "\"a: b\"")
    }
}

/// What a page may open: its own project's tiles only.
final class PageOpenPolicyTests: XCTestCase {
    func testAnotherProjectOrTheAppIsRefused() {
        XCTAssertNil(WebTileHost.address("luca://other/console", project: "shop"))
        XCTAssertNil(WebTileHost.address("app://desktop/file/keymap.yml", project: "shop"))
        // The projects tile only lists projects: any page may show it (the welcome's last card does).
        XCTAssertEqual(WebTileHost.address("app://desktop/projects", project: "shop"), TileURI.app("projects"))
        // So may the keys tutorial (the welcome's last card opens it).
        XCTAssertEqual(WebTileHost.address("app://desktop/keys", project: "shop"), TileURI.app("keys"))
        XCTAssertNil(WebTileHost.address("other://shop/ideas", project: "shop"))
        XCTAssertNil(WebTileHost.address("", project: "shop"))
    }

    func testOwnProjectAndBarePathsAreAllowed() {
        XCTAssertEqual(WebTileHost.address("luca://shop/console", project: "shop"), TileURI("luca://shop/console"))
        XCTAssertEqual(WebTileHost.address("doc/notes/a.md", project: "shop"), TileURI("luca://shop/doc/notes/a.md"))
        XCTAssertEqual(WebTileHost.address("/endpoints", project: "shop"), TileURI("luca://shop/endpoints"))
    }
}

final class PageKeyTests: XCTestCase {
    func testSpecsReadLikeKitJS() {
        XCTAssertEqual(PageKey(spec: "b", label: "Buy")?.stroke, KeyStroke(key: "b"))
        XCTAssertEqual(PageKey(spec: "K", label: "")?.stroke, KeyStroke(key: "k", shift: true))
        XCTAssertEqual(PageKey(spec: "Enter", label: "")?.stroke, KeyStroke(key: "Enter"))
        XCTAssertEqual(PageKey(spec: "ctrl+k", label: "")?.stroke, KeyStroke(key: "k", ctrl: true))
        XCTAssertEqual(PageKey(spec: "alt+shift+Enter", label: "")?.stroke, KeyStroke(key: "Enter", shift: true, alt: true))
        XCTAssertEqual(PageKey(spec: "ArrowUp", label: "")?.stroke, KeyStroke(key: "Up"))
        XCTAssertNil(PageKey(spec: "F13", label: ""))
    }

    func testListKeepsTheNewestOfTwoSameKeys() {
        let keys = PageKey.list(from: [["key": "b", "label": "new"], ["key": "b", "label": "old"], ["key": "x"]])
        XCTAssertEqual(keys.map(\.label), ["new", "x"])
    }

    func testAltAlsoTakesLeftOptionAsMod() {
        let key = PageKey(spec: "alt+p", label: "")!
        XCTAssertTrue(key.matches(KeyStroke(key: "p", mod: true)))
        XCTAssertFalse(PageKey(spec: "p", label: "")!.matches(KeyStroke(key: "p", mod: true)))
    }

    func testPageKeysNeverTakeShellChords() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertTrue(map.startsShellChord(KeyStroke(key: "Space")))
        XCTAssertTrue(map.startsShellChord(KeyStroke(key: ":")))
        XCTAssertFalse(map.startsShellChord(KeyStroke(key: "b")))
    }

    func testPressScriptSendsTheDOMKey() {
        let script = PageKey(spec: "ctrl+k", label: "")!.pressScript
        XCTAssertTrue(script.contains("\"key\":\"k\""))
        XCTAssertTrue(script.contains("\"ctrlKey\":true"))
    }
}
