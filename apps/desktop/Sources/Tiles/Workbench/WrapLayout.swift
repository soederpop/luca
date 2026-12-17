import SwiftUI

/// Tags that wrap onto more lines.
struct FlowTags: View {
    let tags: [String]
    let color: Color

    var body: some View {
        WrapLayout(spacing: KitTokens.Space.s3) {
            ForEach(tags, id: \.self) { tag in
                Text(tag)
                    .font(WorkbenchStyle.code(KitTokens.TypeScale.xs, weight: .semibold))
                    .foregroundStyle(color)
                    .padding(.horizontal, KitTokens.Space.s4)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(color.opacity(0.14)))
            }
        }
    }
}

/// A plain flow layout: left to right, then the next line.
struct WrapLayout: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += row + spacing; row = 0 }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            row = max(row, size.height)
        }
        return CGSize(width: min(widest, width), height: y + row)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}
