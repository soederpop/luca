import XCTest
@testable import LucaDesktop

final class GroupTests: XCTestCase {
    let screen = CGRect(x: 0, y: 0, width: 1800, height: 1000)
    let gap: CGFloat = 6

    /// Three tiles side by side, organized: A | B | C.
    private func organizedRow() -> (Workspace, UUID, UUID, UUID) {
        var ws = Workspace()
        let a = UUID(), b = UUID(), c = UUID()
        ws.add(a, frame: CGRect(x: 0, y: 0, width: 580, height: 1000))
        ws.add(b, frame: CGRect(x: 600, y: 0, width: 580, height: 1000))
        ws.add(c, frame: CGRect(x: 1200, y: 0, width: 580, height: 1000))
        ws.toggleMode(in: screen, gap: gap)
        return (ws, a, b, c)
    }

    private func leftToRight(_ ws: Workspace) -> [UUID] {
        ws.visibleTiles().sorted { ws.frames[$0]!.minX < ws.frames[$1]!.minX }
    }

    func testCloseTakesTheNewestMemberAndTheRestTakesItsSpace() {
        var ws = Workspace()
        let chat = UUID(), canvas = UUID(), other = UUID()
        let whole = CGRect(x: 100, y: 100, width: 1000, height: 600)
        let split = Shell.splitFrames(whole)
        ws.add(chat, frame: split.anchor)
        ws.add(other, frame: CGRect(x: 1300, y: 100, width: 300, height: 300))
        ws.add(canvas, frame: split.next)
        ws.join(chat, with: canvas, toward: .right)
        ws.focused = chat
        XCTAssertEqual(ws.closesFirst(from: chat), canvas, "the canvas goes before its chat")
        XCTAssertEqual(ws.closesFirst(from: canvas), canvas)
        XCTAssertEqual(ws.closesFirst(from: other), other, "a tile alone closes itself")
        ws.remove(canvas, reclaim: true)
        XCTAssertEqual(ws.frames[chat], whole, "the chat has the group's whole space again")
        XCTAssertEqual(ws.focused, chat)
        XCTAssertFalse(ws.isGrouped(chat))
        XCTAssertEqual(ws.closesFirst(from: chat), chat, "the next close takes the chat")
    }

    func testClosingTheFocusedMemberKeepsFocusInTheGroup() {
        var ws = Workspace()
        let helper = UUID(), other = UUID(), chat = UUID()
        let whole = CGRect(x: 0, y: 0, width: 1000, height: 600)
        let split = Shell.splitFrames(whole, share: 0.8, sideBySide: true)
        ws.add(helper, frame: split.anchor)
        ws.add(other, frame: CGRect(x: 1300, y: 100, width: 300, height: 300))
        ws.add(chat, frame: split.next)
        ws.join(helper, with: chat, toward: .right)
        XCTAssertEqual(ws.focused, chat)
        ws.remove(chat, reclaim: true)
        XCTAssertEqual(ws.focused, helper, "not the tile that happened to open before the chat")
        XCTAssertEqual(ws.frames[helper], whole)
    }

    func testACompanionInOrganizedModeTakesItsShareBesideTheTile() {
        var ws = Workspace()
        let helper = UUID(), chat = UUID()
        ws.add(helper, frame: CGRect(x: 0, y: 0, width: 600, height: 1000))
        ws.toggleMode(in: screen, gap: gap)
        ws.focused = helper
        ws.add(chat, frame: .zero, axis: .horizontal, share: 0.8)
        ws.applyTree(in: screen, gap: gap)
        XCTAssertLessThan(ws.frames[helper]!.minX, ws.frames[chat]!.minX)
        XCTAssertEqual(ws.frames[chat]!.width / (screen.width - gap), 0.8, accuracy: 0.01)
        XCTAssertEqual(ws.frames[chat]!.height, ws.frames[helper]!.height)
    }

    func testJoinInOrganizedModeMakesTheGroupOneSubtree() {
        var (ws, a, b, c) = organizedRow()
        ws.join(a, with: c, toward: .right)
        XCTAssertEqual(ws.members(of: c), [a, c])
        XCTAssertEqual(Set(ws.tree!.subtree(containing: [a, c])!.tiles), [a, c], "nothing sits between the members")
        XCTAssertEqual(Set(ws.tree!.tiles), [a, b, c])
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(leftToRight(ws), [a, c, b], "C lands right of A, where it was asked to go")
    }

    func testGroupMoveInOrganizedModeMovesEveryMember() {
        var (ws, a, b, c) = organizedRow()
        ws.join(a, with: b, toward: .right)
        ws.applyTree(in: screen, gap: gap)
        ws.moveGroup(of: a, .right, half: .zero, gap: gap, visible: ws.visibleTiles())
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(leftToRight(ws), [c, a, b], "the group swaps with its neighbor as one block")
    }

    func testGroupMoveInFreeModeFitsTheWholeGroupIntoTheHalf() {
        var ws = Workspace()
        let a = UUID(), b = UUID(), c = UUID()
        ws.add(a, frame: CGRect(x: 100, y: 100, width: 400, height: 400))
        ws.add(b, frame: CGRect(x: 520, y: 100, width: 400, height: 400))
        ws.add(c, frame: CGRect(x: 1300, y: 600, width: 300, height: 300))
        ws.join(a, with: b, toward: .right)
        let half = Neighbors.half(of: screen, .right, gap: gap)
        let cBefore = ws.frames[c]
        ws.moveGroup(of: b, .right, half: half, gap: gap, visible: ws.visibleTiles())
        XCTAssertTrue(half.insetBy(dx: -1, dy: -1).contains(ws.frames[a]!))
        XCTAssertTrue(half.insetBy(dx: -1, dy: -1).contains(ws.frames[b]!))
        XCTAssertLessThan(ws.frames[a]!.minX, ws.frames[b]!.minX, "members keep their places in the block")
        XCTAssertEqual(ws.frames[c], cBefore, "a tile outside the group stays")
    }

    func testFlipInOrganizedModeSwapsThePairAndKeepsSizes() {
        var (ws, a, b, c) = organizedRow()
        ws.join(b, with: c, toward: .right)
        ws.applyTree(in: screen, gap: gap)
        let widthB = ws.frames[b]!.width, widthC = ws.frames[c]!.width
        XCTAssertTrue(ws.flip(c))
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(leftToRight(ws), [a, c, b], "the canvas goes to the other side of its chat")
        XCTAssertEqual(ws.frames[b]!.width, widthB, accuracy: 1)
        XCTAssertEqual(ws.frames[c]!.width, widthC, accuracy: 1)
        XCTAssertTrue(ws.flip(c))
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(leftToRight(ws), [a, b, c], "a second flip puts it back")
    }

    func testFlipInFreeModeMirrorsTheGroupInItsBox() {
        var ws = Workspace()
        let chat = UUID(), canvas = UUID(), other = UUID()
        ws.add(chat, frame: CGRect(x: 100, y: 100, width: 300, height: 600))
        ws.add(canvas, frame: CGRect(x: 406, y: 100, width: 500, height: 600))
        ws.add(other, frame: CGRect(x: 1300, y: 600, width: 300, height: 300))
        XCTAssertFalse(ws.flip(chat), "a loose tile has nothing to flip with")
        ws.join(chat, with: canvas, toward: .right)
        XCTAssertTrue(ws.flip(chat))
        XCTAssertEqual(ws.frames[canvas], CGRect(x: 100, y: 100, width: 500, height: 600))
        XCTAssertEqual(ws.frames[chat], CGRect(x: 606, y: 100, width: 300, height: 600))
        XCTAssertEqual(ws.frames[other], CGRect(x: 1300, y: 600, width: 300, height: 300))
    }

    func testFlipInFreeModeSwapsAStackedPairTopAndBottom() {
        var ws = Workspace()
        let chat = UUID(), canvas = UUID()
        ws.add(chat, frame: CGRect(x: 100, y: 100, width: 500, height: 300))
        ws.add(canvas, frame: CGRect(x: 100, y: 406, width: 500, height: 400))
        ws.join(chat, with: canvas, toward: .up)
        XCTAssertTrue(ws.flip(canvas))
        XCTAssertEqual(ws.frames[canvas], CGRect(x: 100, y: 100, width: 500, height: 400))
        XCTAssertEqual(ws.frames[chat], CGRect(x: 100, y: 506, width: 500, height: 300))
    }

    func testGroupZoomInOrganizedModeShowsOnlyTheGroupAndBack() {
        var (ws, a, b, c) = organizedRow()
        ws.join(b, with: c, toward: .right)
        ws.toggleZoom(c, in: screen, gap: gap)
        XCTAssertEqual(Set(ws.visibleTiles()), [b, c])
        ws.applyTree(in: screen, gap: gap)
        let box = ws.frames[b]!.union(ws.frames[c]!)
        XCTAssertEqual(box, screen.insetBy(dx: gap, dy: gap).integral, "the group fills the workspace")
        ws.toggleZoom(b, in: screen, gap: gap)
        XCTAssertNil(ws.zoomed)
        XCTAssertEqual(Set(ws.visibleTiles()), [a, b, c])
    }

    func testAddingATileWhileZoomedEndsTheZoom() {
        var (ws, a, b, c) = organizedRow()
        ws.toggleZoom(c, in: screen, gap: gap)
        XCTAssertEqual(ws.zoomed, c)
        let d = UUID()
        ws.add(d, frame: CGRect(x: 40, y: 40, width: 300, height: 200))
        XCTAssertNil(ws.zoomed, "a new tile zooms out, else it opens as a loose window over the zoomed one")
        XCTAssertEqual(Set(ws.visibleTiles()), [a, b, c, d])
        ws.applyTree(in: screen, gap: gap)
        XCTAssertNotEqual(ws.frames[d], CGRect(x: 40, y: 40, width: 300, height: 200), "the tree sets its frame")
    }

    func testGroupZoomInFreeModeRestoresEveryFrame() {
        var ws = Workspace()
        let a = UUID(), b = UUID()
        ws.add(a, frame: CGRect(x: 100, y: 100, width: 400, height: 300))
        ws.add(b, frame: CGRect(x: 520, y: 100, width: 400, height: 300))
        ws.join(a, with: b, toward: .right)
        let before = ws.frames
        ws.toggleZoom(a, in: screen, gap: gap)
        XCTAssertGreaterThan(ws.frames[a]!.width, 400)
        XCTAssertGreaterThan(ws.frames[b]!.width, 400)
        ws.toggleZoom(b, in: screen, gap: gap)
        XCTAssertEqual(ws.frames, before)
    }

    func testClosingAMemberDissolvesATwoTileGroup() {
        var (ws, a, b, c) = organizedRow()
        ws.join(a, with: b, toward: .right)
        ws.join(b, with: c, toward: .right)
        XCTAssertEqual(Set(ws.members(of: a)), [a, b, c], "joining into a group grows it")
        for m in ws.members(of: a) { ws.remove(m) }
        XCTAssertTrue(ws.tiles.isEmpty)
        XCTAssertTrue(ws.groups.isEmpty)
        XCTAssertNil(ws.tree)
    }

    func testUngroupAndRemoveKeepGroupsValid() {
        var (ws, a, b, c) = organizedRow()
        ws.join(a, with: b, toward: .right)
        ws.remove(b)
        XCTAssertTrue(ws.groups.isEmpty, "a group of one is no group")
        ws.join(a, with: c, toward: .right)
        ws.ungroup(c)
        XCTAssertFalse(ws.isGrouped(a))
    }

    func testGroupsSurviveSaveAndLoad() throws {
        var (ws, a, b, _) = organizedRow()
        ws.join(a, with: b, toward: .right)
        let data = try JSONEncoder().encode(ws)
        let back = try JSONDecoder().decode(Workspace.self, from: data)
        XCTAssertEqual(back.groups, [[a, b]])
    }

    func testSoloThenUnsoloGivesBackTheSameTree() {
        var (ws, a, b, c) = organizedRow()
        ws.join(b, with: c, toward: .right)
        ws.applyTree(in: screen, gap: gap)
        let tree = ws.tree, frames = ws.frames
        // Solo hides B's project: A and C reflow.
        let keep: (UUID) -> Bool = { $0 != b }
        ws.applyTree(in: screen, gap: gap, visible: keep)
        XCTAssertEqual(Set(ws.visibleTiles(keep)), [a, c])
        XCTAssertGreaterThan(ws.frames[c]!.width, frames[c]!.width, "the tree reflows around the hidden tile")
        XCTAssertEqual(ws.tree, tree, "solo never edits the tree")
        ws.applyTree(in: screen, gap: gap)
        XCTAssertEqual(ws.tree, tree)
        XCTAssertEqual(ws.frames, frames, "un-solo gives back the same shape")
    }
}
