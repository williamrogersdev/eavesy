//! Which commands only look: they list names, sizes, dates or ports, and can't write, run
//! something else, reach the network or read what's in a file. These run without a card.
//! Anything not plainly on this list asks, as every command used to.

/// Everything the shell would read as more than plain words is out, but for `|` between
/// commands and `*` in a name. So are quotes that hold anything else.
fn stages(command: &str) -> Option<Vec<Vec<String>>> {
    let plain = |c: char| c.is_alphanumeric() || "_./~:,+@%-".contains(c);
    let mut stages = vec![Vec::new()];
    let mut word: Option<String> = None;
    let mut quote: Option<char> = None;
    const HUSH: &str = ">/dev/null";
    let mut rest = command.chars().peekable();
    while let Some(c) = rest.next() {
        match (quote, c) {
            (Some(open), _) if c == open => quote = None,
            (Some(_), _) if plain(c) || matches!(c, ' ' | '*' | '&' | '(' | ')') => word.get_or_insert_default().push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            (None, ' ') => stages.last_mut()?.extend(word.take()),
            // Leaves out complaints about folders it can't open.
            (None, '2') if word.is_none() && rest.clone().take(HUSH.len()).eq(HUSH.chars()) && rest.clone().nth(HUSH.len()).is_none_or(|next| matches!(next, ' ' | '|')) => {
                rest.nth(HUSH.len() - 1);
            }
            // Where `find -exec` puts a name, and what ends it.
            (None, '{') if word.is_none() && rest.next_if_eq(&'}').is_some() => word = Some("{}".into()),
            (None, '\\') if word.is_none() && rest.next_if_eq(&';').is_some() => word = Some(";".into()),
            (None, '|') => {
                stages.last_mut()?.extend(word.take());
                stages.push(Vec::new());
            }
            (None, _) if plain(c) || c == '*' => word.get_or_insert_default().push(c),
            _ => return None,
        }
    }
    if quote.is_some() {
        return None;
    }
    stages.last_mut()?.extend(word);
    stages.iter().all(|stage| !stage.is_empty()).then_some(stages)
}

/// A bundle of one-letter options, such as `-lah`, made only of these.
fn letters(arg: &str, allowed: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| allowed.contains(c)))
}

fn number(arg: &str) -> bool {
    !arg.is_empty() && arg.chars().all(|c| c.is_ascii_digit())
}

fn lists(program: &str, args: &[String]) -> bool {
    let options_and_paths = |allowed: &str| args.iter().all(|arg| if arg.starts_with('-') { letters(arg, allowed) } else { !matches!(arg.as_str(), "{}" | ";") });
    match program {
        "ls" => options_and_paths("1ACFGRSTUacdfghiklmnopqrstuw"),
        // -d takes a depth, on its own or right after.
        "du" => options_and_paths("achkmsxd0123456789"),
        "df" => options_and_paths("Hahklm"),
        "find" => {
            let mut args = args.iter();
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "-name" | "-iname" | "-type" | "-size" | "-mtime" | "-mmin" | "-maxdepth" | "-mindepth" | "-path" => {
                        if args.next().is_none() {
                            return false;
                        }
                    }
                    "-print" | "-print0" | "-ls" | "-empty" | "-not" | "-o" | "-prune" => {}
                    // Sizes and dates of what it found.
                    "-exec" => {
                        let run = args.by_ref().take_while(|arg| *arg != "{}").cloned().collect::<Vec<_>>();
                        if !sizes(&run) || !args.next().is_some_and(|end| matches!(end.as_str(), ";" | "+")) {
                            return false;
                        }
                    }
                    path if path.starts_with('-') => return false,
                    _ => {}
                }
            }
            true
        }
        // Ports only: `-i`, with what to look for right after it or as the next word.
        "lsof" => {
            let port = |arg: &str| arg.starts_with(':') || arg.to_ascii_lowercase().starts_with("tcp") || arg.to_ascii_lowercase().starts_with("udp");
            // Or the files one process has open, by its number.
            let mut one = args.iter();
            let mut process = false;
            while let Some(arg) = one.next() {
                match arg.as_str() {
                    "-p" => process = one.next().is_some_and(|id| number(id)),
                    "-d" if one.next().is_some_and(|which| which.chars().all(|c| c.is_ascii_alphanumeric() || c == ',')) => {}
                    "-Fn" => {}
                    arg if letters(arg, "anPt") => {}
                    _ => {
                        process = false;
                        break;
                    }
                }
            }
            process || args.iter().any(|arg| arg.starts_with("-i"))
                && args.iter().enumerate().all(|(at, arg)| arg.starts_with("-i") || arg.starts_with("-sTCP:") || letters(arg, "nPt") || (at > 0 && args[at - 1] == "-i" && port(arg)))
        }
        "date" => args.iter().all(|arg| arg.starts_with('+')),
        "sw_vers" | "uname" => args.iter().all(|arg| letters(arg, "abcdefghijklmnopqrstuvwxyzV")),
        "pwd" | "whoami" | "uptime" | "hostname" => args.is_empty(),
        "which" => options_and_paths("as"),
        _ => false,
    }
}

/// `du` or `ls` with nothing but options, for names something else hands it.
fn sizes(run: &[String]) -> bool {
    matches!(run.split_first(), Some((program, options)) if matches!(program.as_str(), "du" | "ls") && options.iter().all(|arg| arg.starts_with('-')) && lists(program, options))
}

/// What can come after a `|`: it only trims or orders what the first one listed, and names no file.
fn trims(program: &str, args: &[String]) -> bool {
    match program {
        "head" | "tail" => match args {
            [] => true,
            [count] => count.strip_prefix("-n").or(count.strip_prefix('-')).is_some_and(number),
            [n, count] => n == "-n" && number(count),
            _ => false,
        },
        "sort" => args.iter().all(|arg| letters(arg, "bdfghnruk0123456789,.")),
        "xargs" => sizes(args.strip_prefix(&["-0".to_string()]).unwrap_or(args)),
        "uniq" => args.iter().all(|arg| letters(arg, "cdiu")),
        "wc" => args.iter().all(|arg| letters(arg, "clmw")),
        "grep" => {
            let words = args.iter().skip_while(|arg| letters(arg, "civwnE")).collect::<Vec<_>>();
            matches!(words[..], [word] if !word.starts_with('-'))
        }
        _ => false,
    }
}

pub(super) fn only_looks(command: &str) -> bool {
    let Some(stages) = stages(command) else { return false };
    stages.iter().enumerate().all(|(at, stage)| match stage.split_first() {
        Some((program, args)) if at == 0 => lists(program, args),
        Some((program, args)) => trims(program, args),
        None => false,
    })
}

#[cfg(test)]
mod tests {
    use super::only_looks;

    #[test]
    fn looking_around_does_not_ask() {
        for command in [
            "ls",
            "ls -lahS ~/Downloads | head -n 5",
            "ls -1 '~/Desktop/speed test'",
            "ls *.pdf | wc -l",
            "du -sh ~/Downloads/* | sort -hr | head -5",
            "du -d1 ~/Movies | sort -nrk1 | tail -n3",
            "find ~/Downloads -maxdepth 1 -type f -size +100M",
            "find . -name '*.key' -mtime -7 | grep -i deck",
            "find ~/Downloads -type f -exec du -h {} + | sort -rh | head -n 5",
            "find ~/Downloads -type f -exec du -k {} \\; 2>/dev/null | sort -nr | head -5",
            "find ~/Downloads -type f -print0 | xargs -0 du -h 2>/dev/null | sort -rh | head -5",
            "lsof -nP -iTCP:3000 -sTCP:LISTEN",
            "lsof -i :3000 -n | grep LISTEN",
            "lsof -a -p 4312 -d cwd",
            "lsof -a -p 4312 -d cwd -Fn | tail -1",
            "date +%Y-%m-%d",
            "df -h",
            "sw_vers",
        ] {
            assert!(only_looks(command), "{command}");
        }
    }

    #[test]
    fn anything_that_could_write_run_or_read_a_file_asks() {
        for command in [
            "",
            "|",
            "ls |",
            "ls; rm x",
            "ls && rm x",
            "ls & rm x",
            "ls\nrm x",
            "ls > x",
            "ls < x",
            "ls $(rm x)",
            "ls `rm x`",
            "ls $HOME",
            "ls \"$(rm x)\"",
            "ls 'a",
            "ls *(e:rm:)",
            "ls {a,b}",
            "ls \\; rm x",
            "X=1 ls",
            "/tmp/ls",
            "./ls",
            "ls --help",
            "cat notes.txt",
            "head notes.txt",
            "ls | head notes.txt",
            "ls | sort -o x",
            "ls | sort --output x",
            "ls | sort notes.txt",
            "ls | uniq - x",
            "ls | grep a notes.txt",
            "ls | grep -f notes.txt",
            "ls | grep -r a",
            "ls | xargs rm",
            "ls | sh",
            "ls | tee x",
            "find . -delete",
            "find . -exec rm x",
            "find . -fprint x",
            "find . -exec rm {} \\;",
            "find . -exec du -h {} \\; -delete",
            "find . -exec du {} x \\;",
            "find . -exec sh -c du {} +",
            "ls | xargs -0 rm",
            "ls | xargs",
            "ls | xargs -I x du",
            "find . -exec du {}",
            "ls 2>x",
            "ls 2>/dev/null/x",
            "ls 'a 2>/dev/null b'",
            "ls 2>/dev/null; rm x",
            "ls {}",
            "ls>/dev/null",
            "find . -name",
            "find . -name x -delete",
            "date 0101000026",
            "hostname evil",
            "lsof",
            "lsof -nP",
            "lsof -i /tmp/x",
            "lsof -p 4312 /tmp/x",
            "lsof -p x",
            "lsof -d cwd",
            "git status",
            "ps aux",
            "osascript -e beep",
            "curl example.com",
        ] {
            assert!(!only_looks(command), "{command}");
        }
    }
}
