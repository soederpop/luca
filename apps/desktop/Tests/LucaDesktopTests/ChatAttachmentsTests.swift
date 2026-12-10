import XCTest
@testable import LucaDesktop

final class ChatAttachmentsTests: XCTestCase {
    func testAPasteIsFilesOrPicturesOnlyWhenItHasNoRealText() {
        XCTAssertTrue(ChatAttachments.pastesFiles(hasFiles: true, hasImage: false, text: "a.png"))
        XCTAssertTrue(ChatAttachments.pastesFiles(hasFiles: false, hasImage: true, text: nil))
        XCTAssertTrue(ChatAttachments.pastesFiles(hasFiles: false, hasImage: true, text: "https://x.com/a.png"))
        // A spreadsheet's cells come with a picture of them: that paste is text.
        XCTAssertFalse(ChatAttachments.pastesFiles(hasFiles: false, hasImage: true, text: "a\tb\n1\t2"))
        XCTAssertFalse(ChatAttachments.pastesFiles(hasFiles: false, hasImage: false, text: "hello"))
    }

    func testPicturesAModelCannotTakeBecomePNG() {
        XCTAssertTrue(ChatAttachments.keepsAsIs(mime: "image/png"))
        XCTAssertTrue(ChatAttachments.keepsAsIs(mime: "video/quicktime"))
        XCTAssertFalse(ChatAttachments.keepsAsIs(mime: "image/heic"))
        XCTAssertEqual(ChatAttachments.mime(forExtension: "MOV"), "video/quicktime")
        XCTAssertEqual(ChatAttachments.mime(forExtension: "jpg"), "image/jpeg")
    }

    func testASendShowsTheFilesAtOnceThenTheHostsCopiesAndKeepsThemInTheMessage() throws {
        var t = WorkbenchChatTranscript()
        t.begin(user: "", attachments: [WorkbenchChatAttachment(name: "shot.png", mime: "image/png", path: "")])
        XCTAssertEqual(t.live?.attachments.map(\.name), ["shot.png"])
        let start = try JSONDecoder().decode(WorkbenchEvent.self, from: Data("""
        {"type":"chat-start","assistant":"a","conversationId":"c","turnId":"t1","text":"",
         "attachments":[{"name":"shot.png","mime":"image/png","path":".luca/attachments/c/x-shot.png","sizeText":"4 B","inline":true}]}
        """.utf8))
        t.apply(start)
        XCTAssertEqual(t.live?.attachments.first?.path, ".luca/attachments/c/x-shot.png")
        let done = try JSONDecoder().decode(WorkbenchEvent.self, from: Data("""
        {"type":"chat-done","assistant":"a","conversationId":"c","turnId":"t1","text":"A screenshot."}
        """.utf8))
        t.apply(done)
        XCTAssertEqual(t.messages.map(\.role), ["user", "assistant"])
        XCTAssertEqual(t.messages[0].attachments?.first?.inline, true)
    }

    @MainActor
    func testAPasteOfSeveralPicturesOrFilesAttachesEachOne() throws {
        let board = NSPasteboard(name: NSPasteboard.Name("luca-test-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let image = NSImage(size: NSSize(width: 4, height: 4), flipped: false) { rect in NSColor.red.setFill(); rect.fill(); return true }
        let png = try XCTUnwrap(ChatAttachments.pngData(image))
        board.clearContents()
        let items = (0..<2).map { _ -> NSPasteboardItem in
            let item = NSPasteboardItem()
            item.setData(png, forType: .png)
            return item
        }
        board.writeObjects(items)
        let pictures = try XCTUnwrap(ChatAttachments.read(board))
        XCTAssertEqual(pictures.map(\.name), ["pasted-1.png", "pasted-2.png"])
        XCTAssertEqual(pictures.map(\.mime), ["image/png", "image/png"])

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("luca-attach-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let movie = folder.appendingPathComponent("clip.mov"), notes = folder.appendingPathComponent("notes.txt")
        try Data("m".utf8).write(to: movie)
        try Data("n".utf8).write(to: notes)
        board.clearContents()
        board.writeObjects([movie as NSURL, notes as NSURL])
        let files = try XCTUnwrap(ChatAttachments.read(board))
        XCTAssertEqual(files.map(\.name), ["clip.mov", "notes.txt"])
        XCTAssertEqual(files.first?.mime, "video/quicktime")

        board.clearContents()
        board.setString("just words", forType: .string)
        XCTAssertNil(ChatAttachments.read(board))
    }
}
