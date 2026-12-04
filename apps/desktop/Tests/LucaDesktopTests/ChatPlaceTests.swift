import XCTest
@testable import LucaDesktop

final class ChatPlaceTests: XCTestCase {
    private let asked = ChatPlace.Chat(id: UUID(), conversation: "asked", workspace: 0)
    private let other = ChatPlace.Chat(id: UUID(), conversation: "other", workspace: 1)

    private func pick(_ conversation: String?, _ chats: [ChatPlace.Chat], focused: UUID? = nil, current: Int = 1, left: Int? = nil, home: Int? = nil) -> ChatPlace {
        ChatPlace.pick(conversation: conversation, chats: chats, focused: focused, current: current, left: left, projectHome: home)
    }

    func testAnOpenChatWinsOverTheOneInFocus() {
        XCTAssertEqual(pick("asked", [asked, other], focused: other.id), .beside(asked.id))
    }

    func testAClosedChatDoesNotFollowTheUser() {
        XCTAssertEqual(pick("asked", [other], focused: other.id, left: 0, home: 1), .on(0), "the workspace its tile was on")
        XCTAssertEqual(pick("asked", [other], focused: other.id, home: 3), .on(3), "a chat never seen: the project's workspace")
        XCTAssertEqual(pick("asked", []), .on(1), "no tile of the project anywhere")
    }

    func testOneConversationInTwoTilesTakesTheOneInView() {
        let twin = ChatPlace.Chat(id: UUID(), conversation: "asked", workspace: 1)
        XCTAssertEqual(pick("asked", [asked, twin]), .beside(twin.id))
        XCTAssertEqual(pick("asked", [asked, twin], current: 5), .beside(asked.id))
    }

    func testAChatStillOpeningHasNoIdYet() {
        let opening = ChatPlace.Chat(id: UUID(), conversation: "new", workspace: 0)
        XCTAssertEqual(pick("asked", [opening, other], focused: other.id), .beside(opening.id))
        XCTAssertEqual(pick("asked", [opening, other], left: 2), .on(2), "a closed chat is not the one opening")
    }

    func testNoChatNamed() {
        XCTAssertEqual(pick(nil, [asked, other], focused: asked.id), .beside(asked.id))
        XCTAssertEqual(pick(nil, [asked, other]), .beside(other.id))
        XCTAssertEqual(pick(nil, [asked]), .beside(asked.id), "elsewhere, not the workspace in view")
        XCTAssertEqual(pick(nil, [], home: 2), .on(2))
    }
}
