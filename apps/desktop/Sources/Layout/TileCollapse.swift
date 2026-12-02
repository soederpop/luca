import CoreGraphics

/// A tile too small for its body shows a label in its place: the title
/// down the side of a narrow tile, the header alone on a short one. Pure.
enum TileCollapse: Equatable {
    case none, narrow, short

    /// The smallest tile any body is drawn in. A kind may ask for more
    /// (`TileContent.minimumSize`).
    static let floor = CGSize(width: 220, height: 120)
    /// The smallest window: room for the label.
    static let label = CGSize(width: 40, height: 30)

    /// Narrow wins: a tile that is both narrow and short reads down its side.
    static func of(_ size: CGSize, minimum: CGSize) -> TileCollapse {
        if size.width < minimum.width { return .narrow }
        if size.height < minimum.height { return .short }
        return .none
    }
}
