import EavesyKit
import SwiftUI

/// One item, opened like a page from the file: its kind's tab, its name,
/// when and where it was kept, then what is inside.
struct DetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let detail: Detail
    @State private var editing: LibraryEntry?
    @State private var confirmingDelete = false

    var body: some View {
        let entry = model.entry(detail.entryId)
        ScrollView {
            if let entry {
                let look = EntryLook(entry, signedIn: model.signedIn, store: model.store)
                VStack(alignment: .leading, spacing: 20) {
                    header(entry, look)
                    content(entry, look)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, Ev.gutter)
                .padding(.top, 8)
                .padding(.bottom, 40)
            }
        }
        .background(Ev.paper)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let entry, case .local(let item) = entry, item.kind == .note, let text = item.text {
                ToolbarItem(placement: .topBarTrailing) { ShareLink(item: text) }
            }
            if let entry, model.canEdit(entry) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Edit") { editing = entry }
                }
            }
            if let entry, model.canDelete(entry) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Delete", systemImage: "trash", role: .destructive) { confirmingDelete = true }
                }
            }
        }
        .confirmationDialog("Delete this from every device?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                guard let entry else { return }
                model.delete(entry)
                dismiss()
            }
        } message: {
            Text("You can undo for a few seconds.")
        }
        .sheet(item: Binding(get: { editing.map(EditTarget.init) }, set: { editing = $0?.entry })) { target in
            NoteComposer(editing: target.entry, text: Self.text(of: target.entry) ?? "")
        }
        // Discarded, or gone from the account: there is nothing left to show.
        .onChange(of: entry == nil) { _, gone in if gone { dismiss() } }
    }

    private func header(_ entry: LibraryEntry, _ look: EntryLook) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                KindTab(kind: look.kind, symbol: look.symbol, size: 28)
                Text(look.kindLabel).font(Ev.ui).foregroundStyle(look.kind.ink)
            }
            Text(look.title)
                .font(Ev.title(26))
                .foregroundStyle(Ev.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text(([Self.when(entry.date)] + look.bits).joined(separator: "  ·  "))
                .font(Ev.small)
                .foregroundStyle(Ev.ink3)
                .monospacedDigit()
        }
    }

    @ViewBuilder
    private func content(_ entry: LibraryEntry, _ look: EntryLook) -> some View {
        switch entry {
        case .local(let item):
            standing(item, look)
            switch item.kind {
            case .note:
                NoteText(text: Self.body(of: item.text ?? "", titled: item.title))
            case .photo, .screenshot:
                if let image = look.image { Picture(source: image) }
                WordsInPicture(words: item.text)
            case .recording:
                if let meetingId = item.remoteId, item.finalized {
                    if item.state == .synced, model.signedIn {
                        RecordingPlayer(recordingId: meetingId, knownDuration: Double(item.durationMs) / 1_000)
                    }
                    RecordingBody(meetingId: meetingId)
                }
            }
        case .remote(let item):
            switch item.kind {
            case .recording:
                if model.signedIn { RecordingPlayer(recordingId: item.remoteId, knownDuration: item.durationSec) }
                RecordingBody(meetingId: item.remoteId)
            case .note:
                RemoteNote(item: item)
            case .photo, .screenshot:
                Picture(source: .remote(item.remoteId))
                WordsInPicture(words: item.preview)
            }
        }
    }

    /// Where something on this phone stands, and the one thing to do about it.
    @ViewBuilder
    private func standing(_ item: OutboxItem, _ look: EntryLook) -> some View {
        if let error = item.lastError, item.state == .failed || item.state == .pending {
            VStack(alignment: .leading, spacing: 12) {
                Text(error).font(.subheadline).foregroundStyle(Ev.warnInk).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Button("Try again") { model.retry(item) }
                        .font(Ev.ui)
                        .foregroundStyle(Ev.onCoat)
                        .padding(.horizontal, 16)
                        .frame(height: 40)
                        .background(Ev.coat, in: Capsule())
                    Button("Discard") {
                        model.discard(item)
                        dismiss()
                    }
                    .font(Ev.ui)
                    .foregroundStyle(Ev.ink2)
                    .padding(.horizontal, 10)
                    .frame(height: 40)
                }
                .buttonStyle(.plain)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Ev.warnSoft, in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
        } else if let status = look.status {
            let waitingForWords = item.kind == .recording && !item.finalized && item.state != .recording
            VStack(alignment: .leading, spacing: 4) {
                StatusLine(status: status)
                if waitingForWords {
                    Text(model.signedIn ? "The transcript shows up here once this has synced." : "Sign in to get a transcript. The audio stays on this iPhone until then.")
                        .font(.subheadline)
                        .foregroundStyle(Ev.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    /// A note's whole text, as the editor starts from it.
    private static func text(of entry: LibraryEntry) -> String? {
        switch entry {
        case .local(let item): item.text
        case .remote(let row): row.body
        }
    }

    private static func when(_ date: Date) -> String {
        let time = date.formatted(date: .omitted, time: .shortened)
        if Calendar.current.isDateInToday(date) { return "Today, \(time)" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday, \(time)" }
        return date.formatted(.dateTime.weekday(.abbreviated).month().day().hour().minute())
    }

    /// A note's first line is already the page's title; don't say it twice.
    fileprivate static func body(of text: String, titled title: String) -> String {
        let lines = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false)
        // A long first line was cut to make the title, so the text keeps all of it.
        guard let first = lines.first, title.count < 80, OutboxStore.noteTitle(String(first)) == title else { return text }
        return lines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// A day-group style label for the parts of a page.
private struct SectionLabel: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.system(.subheadline, design: .rounded).weight(.bold))
            .foregroundStyle(Ev.ink2)
            .padding(.top, 4)
            .accessibilityAddTraits(.isHeader)
    }
}

/// Long text, set to be read.
private struct NoteText: View {
    let text: String

    var body: some View {
        if !text.isEmpty {
            Text(text)
                .font(Ev.reading)
                .lineSpacing(5)
                .foregroundStyle(Ev.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A picture at full width, framed like a print.
private struct Picture: View {
    @Environment(AppModel.self) private var model
    let source: ImageSource
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image = image ?? Pictures.cached(source) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: Ev.rCtl, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Ev.rCtl, style: .continuous).stroke(Ev.line))
                    .evLift()
            } else if failed {
                Unavailable()
            } else {
                RoundedRectangle(cornerRadius: Ev.rCtl, style: .continuous)
                    .fill(Ev.well)
                    .frame(height: 260)
                    .overlay(ProgressView())
            }
        }
        .task(id: source) {
            do {
                image = try await Pictures.load(source, api: model.api, media: model.media)
                failed = image == nil
            } catch {
                model.loadFailed(error)
                failed = true
            }
        }
    }
}

private struct Unavailable: View {
    var body: some View {
        Text("Couldn't load this one. Check your connection, then open it again.")
            .font(.subheadline)
            .foregroundStyle(Ev.ink2)
    }
}

/// Summary and transcript from the cloud, refreshed while it is still being written.
private struct RecordingBody: View {
    @Environment(AppModel.self) private var model
    let meetingId: String
    @State private var result: SessionResult?
    @State private var failed = false

    var body: some View {
        Group {
            if let result {
                if let summary = result.summary { SummaryFolder(summary: summary, rewritten: result.summaryOverrideMd) }
                if !result.transcript.isEmpty { AskAbout(meetingId: meetingId, title: result.title ?? "Recording") }
                if let notes = result.notesMd?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
                    SectionLabel("Your notes")
                    NoteText(text: notes)
                }
                if result.speakers.count > 1 {
                    Text(result.speakers.joined(separator: ", ")).font(Ev.small).foregroundStyle(Ev.ink3)
                }
                if result.transcript.isEmpty {
                    HStack(spacing: 10) {
                        Mascot(pose: result.isFinal ? .confused : .thinking, size: 28)
                        Text(result.isFinal ? "Didn't hear any words in this one. The audio is still saved." : "Writing it down…")
                            .font(.subheadline)
                            .foregroundStyle(Ev.ink2)
                    }
                    .padding(.top, 4)
                } else {
                    SectionLabel("Transcript")
                    Transcript(lines: result.transcript)
                }
            } else if failed {
                Unavailable()
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
            }
        }
        .task(id: meetingId) {
            while !Task.isCancelled {
                do {
                    let latest = try await model.api.result(meetingId: meetingId)
                    result = latest
                    if latest.isFinal { return }
                } catch {
                    model.loadFailed(error)
                    if result == nil { failed = true }
                    return
                }
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }
}

/// The summary, filed in a manila folder: the overview first, then what was
/// decided, who does what, what to follow up and what is still open.
private struct SummaryFolder: View {
    let summary: SessionResult.Summary
    /// The summary as the user rewrote it elsewhere: shown in place of the overview.
    var rewritten: String?

    var body: some View {
        let own = rewritten?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let overview = own.isEmpty ? summary.overview : own
        if !overview.isEmpty || !summary.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("Summary")
                    .font(Ev.small)
                    .foregroundStyle(Ev.manilaInk)
                    .padding(.horizontal, 14)
                    .frame(height: 26)
                    .background(Ev.manilaSoft, in: UnevenRoundedRectangle(topLeadingRadius: 10, topTrailingRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 14) {
                    if !overview.isEmpty {
                        Text(overview).font(Ev.reading).lineSpacing(4).foregroundStyle(Ev.ink).textSelection(.enabled)
                    }
                    list("Decided", summary.decisions, symbol: "checkmark")
                    list("To do", summary.actionItems.map(Self.line), symbol: "circle")
                    list("Follow up", summary.followUps, symbol: "arrow.turn.down.right")
                    list("Still open", summary.openQuestions, symbol: "questionmark")
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    Ev.manilaSoft,
                    in: UnevenRoundedRectangle(bottomLeadingRadius: Ev.rPanel, bottomTrailingRadius: Ev.rPanel, topTrailingRadius: Ev.rPanel, style: .continuous)
                )
            }
        }
    }

    @ViewBuilder
    private func list(_ title: String, _ items: [String], symbol: String) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(Ev.small).foregroundStyle(Ev.manilaInk)
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        Image(systemName: symbol).font(.system(size: 11, weight: .bold)).foregroundStyle(Ev.manilaInk).frame(width: 14)
                        Text(item).font(.subheadline).foregroundStyle(Ev.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    /// "Send the quote (Sam, by Friday)".
    private static func line(_ item: SessionResult.ActionItem) -> String {
        let who = [item.owner, item.due.map { "by \($0)" }].compactMap { $0 }.joined(separator: ", ")
        return who.isEmpty ? item.text : "\(item.text) (\(who))"
    }
}

/// Opens a conversation about this one recording.
private struct AskAbout: View {
    @Environment(AppModel.self) private var model
    let meetingId: String
    let title: String

    var body: some View {
        Button {
            model.asking = .recording(id: meetingId, title: title)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "sparkles").font(.system(size: 15, weight: .semibold)).foregroundStyle(Ev.meeting)
                Text("Ask about this").font(Ev.ui).foregroundStyle(Ev.ink)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .bold)).foregroundStyle(Ev.ink3)
            }
            .padding(.horizontal, 14)
            .frame(height: 48)
            .background(Ev.well, in: RoundedRectangle(cornerRadius: Ev.rPanel, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

/// What was said: a speaker's name once per turn, the time beside it, the words set to be read.
private struct Transcript: View {
    let lines: [SessionResult.Line]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                let newTurn = index == 0 || lines[index - 1].speaker != line.speaker
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        if newTurn, let speaker = line.speaker { Text(speaker).foregroundStyle(Ev.ink2).fontWeight(.bold) }
                        Text(Self.clock(line.startMs)).foregroundStyle(Ev.ink3).monospacedDigit()
                    }
                    .font(Ev.small)
                    Text(line.text)
                        .font(Ev.reading)
                        .lineSpacing(4)
                        .foregroundStyle(Ev.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private static func clock(_ ms: Int) -> String {
        String(format: "%d:%02d", ms / 60_000, (ms / 1_000) % 60)
    }
}

/// What was read in a picture, when it has any words.
private struct WordsInPicture: View {
    let words: String?

    var body: some View {
        if let words, !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            SectionLabel("Words in this picture")
            NoteText(text: words)
        }
    }
}

/// A note in the account. Shown from this phone's copy when it has one, and
/// read from the account when it doesn't or the note has changed.
private struct RemoteNote: View {
    @Environment(AppModel.self) private var model
    let item: LibraryRow
    @State private var text: String?
    @State private var failed = false

    var body: some View {
        Group {
            // The library's copy first: it has this phone's own edits, sent or not.
            if let text = item.body ?? text {
                NoteText(text: DetailView.body(of: text, titled: item.title))
            } else if failed {
                Unavailable()
            } else {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
            }
        }
        // Again when the note changes on another device while this page is open.
        .task(id: "\(item.id)-\(item.updatedAt)") {
            guard item.body == nil else { return }
            do {
                let fetched = String(decoding: try await model.api.captureContent(id: item.remoteId), as: UTF8.self)
                text = fetched
                model.remember(text: fetched, for: item)
            } catch {
                model.loadFailed(error)
                failed = true
            }
        }
    }
}

/// The note the editor sheet is open for.
private struct EditTarget: Identifiable {
    let entry: LibraryEntry
    var id: String { entry.id }
}
