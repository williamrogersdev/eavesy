import EavesyKit
import SwiftUI

/// Where the To do page sits in the stack.
struct TodoRoute: Hashable {}

/// On the library's first page: how much the user's meetings left to do.
struct TodoRow: View {
    let count: Int

    var body: some View {
        NavigationLink(value: TodoRoute()) {
            HStack(spacing: 10) {
                Image(systemName: "checklist").font(.system(size: 15, weight: .semibold)).foregroundStyle(Ev.manilaInk)
                Text(count == 1 ? "1 thing to do from your meetings" : "\(count) things to do from your meetings")
                    .font(Ev.ui)
                    .foregroundStyle(Ev.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .bold)).foregroundStyle(Ev.ink3)
            }
            .padding(.horizontal, 14)
            .frame(height: 46)
            .background(Ev.manilaSoft, in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

/// Everything the user's meetings left open, under the meeting it came from.
/// Read-only: an item is ticked off where the meeting's notes are edited.
struct TodoView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("To do").font(Ev.title(26)).foregroundStyle(Ev.ink)
                    Text("What your meetings left open, newest first.").font(Ev.small).foregroundStyle(Ev.ink3)
                }
                if model.todo.isEmpty {
                    Text("Nothing open. Action items from your meetings show up here.")
                        .font(.subheadline)
                        .foregroundStyle(Ev.ink2)
                        .padding(.top, 8)
                }
                ForEach(model.todo) { group in
                    VStack(alignment: .leading, spacing: 10) {
                        heading(group)
                        ForEach(group.items) { item in
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Image(systemName: "circle").font(.system(size: 13, weight: .semibold)).foregroundStyle(Ev.manilaInk).frame(width: 16)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.text).font(.subheadline).foregroundStyle(Ev.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                                    if let detail = item.detail {
                                        Text(detail).font(Ev.small).foregroundStyle(Ev.ink3)
                                    }
                                }
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
                if !model.todo.isEmpty {
                    Button {
                        model.asking = .everything(start: "What should I do first from my open action items?")
                    } label: {
                        Label("Ask what to do first", systemImage: "sparkles")
                    }
                    .buttonStyle(WellButtonStyle())
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Ev.gutter)
            .padding(.top, 8)
            .padding(.bottom, 40)
        }
        .background(Ev.paper)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
    }

    /// The meeting's name, opening its page when this phone has it.
    @ViewBuilder
    private func heading(_ group: TodoGroup) -> some View {
        let key = "session:\(group.meetingId)"
        let label = VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(group.title).font(Ev.head).foregroundStyle(Ev.ink).lineLimit(2).multilineTextAlignment(.leading)
                if model.entry(key) != nil {
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(Ev.ink3)
                }
            }
            if let line = Self.line(group) {
                Text(line).font(Ev.small).foregroundStyle(Ev.ink3)
            }
        }
        if model.entry(key) != nil {
            NavigationLink(value: Detail(entryId: key)) { label }.buttonStyle(.plain)
        } else {
            label.accessibilityAddTraits(.isHeader)
        }
    }

    private static func line(_ group: TodoGroup) -> String? {
        let when = group.date.map { $0.formatted(.dateTime.weekday(.abbreviated).month().day()) }
        let parts = [when, group.recordedBy.map { "recorded by \($0)" }].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: "  ·  ")
    }
}
