import XCTest
@testable import LucaDesktop

/// The run tile: a chat assistant's `startRun` with `show` or `longRunning`
/// sends `run-open`, and the app opens `luca://<project>/run/<runId>`.
final class RunTileTests: XCTestCase {
    func testRunOpenFrameDecodesWithItsChat() throws {
        let frame = try JSONDecoder().decode(WorkbenchEvent.self, from: Data("""
        {"type":"run-open","runId":"run-abc-1","display":"luca serve --port 3000","conversationId":"desk-1","at":1}
        """.utf8))
        XCTAssertEqual(frame.type, "run-open")
        XCTAssertEqual(frame.runId, "run-abc-1")
        XCTAssertEqual(frame.display, "luca serve --port 3000")
        XCTAssertEqual(frame.conversationId, "desk-1")
    }

    func testTheAddressIsTheRunTile() throws {
        let uri = RunContent.address(project: "luca", runId: "run-abc-1")
        XCTAssertEqual(uri.kindKey, "luca-run")
        XCTAssertEqual(uri.id, "run-abc-1")
        XCTAssertEqual(TileURI(uri.description)?.id, "run-abc-1")
    }

    func testItsKeysAreInTheDefaultKeymap() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        for action in ["lucaRun.stop", "lucaRun.reload", "lucaRun.restart"] {
            XCTAssertEqual(map.binding(for: action)?.kind, "luca-run", action)
            XCTAssertFalse(map.binding(for: action)?.label.isEmpty ?? true, action)
        }
    }

    func testTheTranscriptAttachesToARunTheHostAlreadyHas() {
        // A shell run as `GET /runs/<id>` sends it, `meta` and all.
        let run = try! JSONDecoder().decode(WorkbenchRun.self, from: Data("""
        {"runId":"run-abc-1","command":"bun run dev","argv":["bash","-c","bun run dev"],"display":"bun run dev","status":"running",
         "code":null,"signal":null,"stopped":false,"statusText":"running","startedAt":1,"ms":5,
         "chunks":[{"seq":0,"stream":"stdout","text":"up\\n"}],"dropped":0,"meta":{"conversationId":"desk-1","longRunning":true}}
        """.utf8))
        var t = RunTranscript(run)
        XCTAssertTrue(t.running)
        let more = try! JSONDecoder().decode(WorkbenchEvent.self, from: Data(#"{"type":"run-output","runId":"run-abc-1","seq":1,"stream":"stdout","text":"ready\n"}"#.utf8))
        XCTAssertTrue(t.take(more))
        XCTAssertEqual(t.segments.map(\.text).joined(), "up\nready\n")
    }
}
