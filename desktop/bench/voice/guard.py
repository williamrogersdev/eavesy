"""Conservative candidate acceptance for English Refine evaluations."""
import re


def accepted(source, candidate):
    """Return None for review when any edit goes beyond the allowed operations."""
    # Ignore a leading filler only. Never normalize punctuation inside a
    # token, numbers, paths or a name. Allow one initial capitalization.
    source = re.sub(r"^(?:(?:um|uh),? +)+", "", source.strip(), flags=re.I)
    options = {source}
    for before, after in (("we was ", "we were "), ("they was ", "they were "),
                          ("she have ", "she has "), ("he have ", "he has ")):
        if source.startswith(before):
            options.add(after + source[len(before):])
    for value in options:
        first = value.split(" ", 1)[0]
        variants = {value}
        if first.isalpha() and first.islower():
            variants.add(value[:1].upper() + value[1:])
        for variant in variants:
            if candidate == variant or (variant[-1:].isalnum() and candidate == variant + "."):
                return candidate
    return None


def guarded(source, candidate, local):
    # Local output owns explicit cancellations. The candidate may only be
    # substituted if it exactly matches local or passes the narrow edit list.
    if candidate == local:
        return local
    if re.search(r"\b(?:no|actually|sorry|instead|rather|cancel)\b", source, flags=re.I):
        return local
    return accepted(source, candidate) or local
