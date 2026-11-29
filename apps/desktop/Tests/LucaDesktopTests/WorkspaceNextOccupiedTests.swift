import XCTest
@testable import LucaDesktop

final class WorkspaceNextOccupiedTests: XCTestCase {
    private func workspaces(occupied: Set<Int>) -> [Workspace] {
        (0..<9).map { index in
            var ws = Workspace()
            if occupied.contains(index) { ws.add(UUID(), frame: .zero) }
            return ws
        }
    }

    func testFindsTheNextOccupiedWorkspace() {
        XCTAssertEqual(Workspace.nextOccupied(after: 1, in: workspaces(occupied: [0, 2])), 2)
    }

    func testWrapsAroundWhenNothingIsAfter() {
        XCTAssertEqual(Workspace.nextOccupied(after: 5, in: workspaces(occupied: [0, 2])), 0)
    }

    func testNilWhenEveryWorkspaceIsEmpty() {
        XCTAssertNil(Workspace.nextOccupied(after: 1, in: workspaces(occupied: [])))
    }
}
