#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
UI/UX Review Knowledge Base Core - Offline BM25 search engine for UI/UX self-review.

Adapted from nextlevelbuilder/ui-ux-pro-max-skill (MIT License).
Restricted strictly to review/audit domains and framework stacks; design-system
generation, color/typography/style/brand generators, and persistence are excluded.
"""

import csv
import difflib
import re
from collections import defaultdict
from math import log
from pathlib import Path

# ============ CONFIGURATION ============
DATA_DIR = Path(__file__).resolve().parent.parent / "data"
MAX_RESULTS = 3

CSV_CONFIG = {
    "ux": {
        "file": "ux-guidelines.csv",
        "search_cols": ["Category", "Issue", "Description", "Platform"],
        "output_cols": [
            "Category",
            "Issue",
            "Platform",
            "Description",
            "Do",
            "Don't",
            "Code Example Good",
            "Code Example Bad",
            "Severity",
        ],
    },
    "web": {
        "file": "app-interface.csv",
        "search_cols": ["Category", "Issue", "Keywords", "Description"],
        "output_cols": [
            "Category",
            "Issue",
            "Platform",
            "Description",
            "Do",
            "Don't",
            "Code Example Good",
            "Code Example Bad",
            "Severity",
        ],
    },
    "react": {
        "file": "react-performance.csv",
        "search_cols": ["Category", "Issue", "Keywords", "Description"],
        "output_cols": [
            "Category",
            "Issue",
            "Platform",
            "Description",
            "Do",
            "Don't",
            "Code Example Good",
            "Code Example Bad",
            "Severity",
        ],
    },
    "icons": {
        "file": "icons.csv",
        "search_cols": ["Category", "Icon Name", "Keywords", "Best For", "Library"],
        "output_cols": [
            "Category",
            "Icon Name",
            "Keywords",
            "Library",
            "Import Code",
            "Usage",
            "Best For",
            "Style",
            "Semantic Role",
            "Allowed Contexts",
        ],
    },
    "chart": {
        "file": "charts.csv",
        "search_cols": [
            "Data Type",
            "Keywords",
            "Best Chart Type",
            "When to Use",
            "When NOT to Use",
            "Accessibility Notes",
        ],
        "output_cols": [
            "Data Type",
            "Keywords",
            "Best Chart Type",
            "Secondary Options",
            "When to Use",
            "When NOT to Use",
            "Data Volume Threshold",
            "Color Guidance",
            "Accessibility Risk",
            "Accessibility Notes",
            "A11y Fallback",
            "Library Recommendation",
            "Interactive Level",
        ],
    },
    "motion": {
        "file": "motion.csv",
        "search_cols": ["Category", "Intensity Tier", "Keywords", "Trigger"],
        "output_cols": [
            "Category",
            "Intensity Tier",
            "Trigger",
            "Duration",
            "Easing",
            "GSAP Snippet",
            "Framework Notes",
            "Do",
            "Don't",
            "Performance Notes",
        ],
    },
}

DOMAIN_ALIASES = {
    "gsap": "motion",
}

AVAILABLE_DOMAINS = list(CSV_CONFIG.keys())

UNTRUNCATED_COLS = {
    "Code Example Good",
    "Code Example Bad",
    "Code Good",
    "Code Bad",
    "GSAP Snippet",
}

STACK_CONFIG = {
    "flutter": {"file": "stacks/flutter.csv"},
    "nextjs": {"file": "stacks/nextjs.csv"},
    "react": {"file": "stacks/react.csv"},
    "html-tailwind": {"file": "stacks/html-tailwind.csv"},
    "shadcn": {"file": "stacks/shadcn.csv"},
    "swiftui": {"file": "stacks/swiftui.csv"},
    "react-native": {"file": "stacks/react-native.csv"},
    "jetpack-compose": {"file": "stacks/jetpack-compose.csv"},
    "vue": {"file": "stacks/vue.csv"},
    "svelte": {"file": "stacks/svelte.csv"},
    "astro": {"file": "stacks/astro.csv"},
    "nuxtjs": {"file": "stacks/nuxtjs.csv"},
    "nuxt-ui": {"file": "stacks/nuxt-ui.csv"},
    "angular": {"file": "stacks/angular.csv"},
}

_STACK_COLS = {
    "search_cols": [
        "Category",
        "Guideline",
        "Description",
        "Do",
        "Don't",
        "Code Good",
        "Code Bad",
    ],
    "output_cols": [
        "Category",
        "Guideline",
        "Description",
        "Do",
        "Don't",
        "Code Good",
        "Code Bad",
        "Severity",
        "Docs URL",
        "Applies To",
        "Status",
        "Verified At",
    ],
}

STACK_CURRENT_VERSIONS = {
    "react": (19,),
    "nextjs": (16,),
    "vue": (3,),
    "svelte": (5,),
    "astro": (7,),
    "angular": (22,),
    "html-tailwind": (4,),
    "nuxtjs": (4,),
    "nuxt-ui": (4,),
    "react-native": (0, 86),
    "flutter": (3, 44),
    "swiftui": (16,),
    "jetpack-compose": (1, 11),
}

_STACK_QUERY_NAMES = {
    "react": r"react",
    "nextjs": r"next(?:\.js|js)?",
    "vue": r"vue",
    "svelte": r"svelte",
    "astro": r"astro",
    "angular": r"angular",
    "html-tailwind": r"tailwind(?:\s*css)?",
    "nuxtjs": r"nuxt(?:\.js|js)?",
    "nuxt-ui": r"nuxt\s*ui",
    "react-native": r"react[\s-]*native",
    "flutter": r"flutter",
    "swiftui": r"(?:ios|swiftui\s+ios)",
    "jetpack-compose": r"(?:jetpack\s*)?compose",
}

AVAILABLE_STACKS = list(STACK_CONFIG.keys())

_INDEX_VERSION = 2
_DOMAIN_SCORE_FLOORS = {
    "icons": 5.8,
    "react": 3.3,
}
_SEARCH_THRESHOLDS = {
    domain: {
        "min_score": _DOMAIN_SCORE_FLOORS.get(domain, 0.0),
        "min_margin": 0.0,
        "min_coverage": 0.0,
    }
    for domain in CSV_CONFIG
}
_STACK_THRESHOLD = {"min_score": 3.6, "min_margin": 0.0, "min_coverage": 1 / 3}
_NO_THRESHOLD = {"min_score": 0.0, "min_margin": 0.0, "min_coverage": 0.0}

_DOMAIN_QUERY_REWRITES = {
    "ux": {
        "ux": "accessibility",
        "usability": "accessibility",
        "wcag": "accessibility",
    },
    "icons": {"lucide": None, "symbol": None, "glyph": None, "pictogram": None},
    "motion": {
        "gsap": "animation",
        "quickto": None,
        "scrolltrigger": "scroll",
        "flip plugin": None,
        "splittext": None,
    },
    "react": {
        "nextjs": "react",
        "usecallback": "memoization",
        "useeffect": "effects",
    },
    "web": {
        "aria": "accessibility",
        "outline": "focus",
        "semantic": None,
        "autocomplete": "input",
        "preconnect": None,
    },
}

_DOMAIN_KEYWORDS = {
    "ux": [
        "ux",
        "usability",
        "accessibility",
        "wcag",
        "contrast",
        "touch",
        "scroll",
        "animation",
        "keyboard",
        "navigation",
        "mobile",
        "responsive",
        "loading",
        "empty state",
        "error state",
    ],
    "web": [
        "aria",
        "focus",
        "outline",
        "semantic",
        "virtualize",
        "autocomplete",
        "form",
        "input type",
        "preconnect",
        "drag reorder",
        "single pointer",
        "touch target",
        "native accessibility",
        "icon button",
    ],
    "react": [
        "react",
        "next.js",
        "nextjs",
        "suspense",
        "memo",
        "usecallback",
        "useeffect",
        "rerender",
        "bundle",
        "waterfall",
        "barrel",
        "dynamic import",
        "rsc",
        "server component",
    ],
    "icons": [
        "icon",
        "icons",
        "lucide",
        "phosphor",
        "heroicons",
        "symbol",
        "glyph",
        "pictogram",
        "svg icon",
    ],
    "chart": [
        "time series",
        "chart",
        "graph",
        "visualization",
        "trend",
        "bar chart",
        "pie",
        "scatter",
        "heatmap",
        "funnel",
        "forecast",
    ],
    "motion": [
        "motion",
        "gsap",
        "reduced motion",
        "prefers-reduced-motion",
        "micro-interaction",
        "stagger",
        "scroll reveal",
        "page transition",
        "shimmer",
        "skeleton loader",
    ],
}

_DOMAIN_TIEBREAK_ORDER = ["ux", "web", "react", "chart", "icons", "motion"]
_DOMAIN_TIEBREAK_RANK = {
    domain: rank for rank, domain in enumerate(_DOMAIN_TIEBREAK_ORDER)
}

# ============ TOKENIZATION ============
_STOPWORDS = {
    "to",
    "in",
    "on",
    "at",
    "is",
    "of",
    "by",
    "or",
    "an",
    "if",
    "no",
    "so",
    "do",
    "be",
    "we",
    "it",
    "as",
    "the",
    "and",
    "for",
    "are",
    "was",
}

_SYNONYMS = {
    "a11y": "accessibility",
    "nav": "navigation",
    "colour": "color",
    "colours": "colors",
    "behaviour": "behavior",
    "ux/ui": "ux ui",
    "dark-mode": "dark",
    "darkmode": "dark",
    "light-mode": "light",
    "lightmode": "light",
    # Japanese review terms -> English corpus terms
    "アクセシビリティ": "accessibility wcag",
    "コントラスト": "contrast color accessibility",
    "フォーカス": "focus keyboard outline",
    "キーボード": "keyboard focus navigation",
    "タッチ領域": "touch target mobile",
    "タップ領域": "touch target mobile",
    "レスポンシブ": "responsive mobile layout",
    "折返し": "wrap overflow text",
    "折り返し": "wrap overflow text",
    "ローディング": "loading skeleton spinner",
    "エラー状態": "error validation recovery",
    "空状態": "empty state feedback",
    "アイコン": "icon aria",
    "グラフ": "chart graph visualization",
    "チャート": "chart graph visualization",
    "アニメーション": "animation motion reduced",
    "フォーム": "form input validation",
    "モーダル": "modal dialog focus",
}

_CJK_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z0-9_]")


def _synonym_rule(variant, canonical):
    if _CJK_CHAR_RE.search(variant):
        left = r"(?<![A-Za-z0-9_])" if _ASCII_WORD_RE.match(variant[0]) else ""
        right = r"(?![A-Za-z0-9_])" if _ASCII_WORD_RE.match(variant[-1]) else ""
        pattern_str = f"{left}{re.escape(variant)}{right}"
        return pattern_str, f" {canonical} "
    return r"(?<!\w)" + re.escape(variant) + r"(?!\w)", canonical


_SORTED_SYNONYMS = sorted(_SYNONYMS.items(), key=lambda item: len(item[0]), reverse=True)
_SYNONYM_RULES = [
    (re.compile(pattern_str, re.IGNORECASE), replacement)
    for variant, canonical in _SORTED_SYNONYMS
    for pattern_str, replacement in [_synonym_rule(variant, canonical)]
]
_SYNONYM_CANDIDATE_RE = re.compile(
    "(?:"
    + "|".join(_synonym_rule(variant, canonical)[0] for variant, canonical in _SORTED_SYNONYMS)
    + ")",
    re.IGNORECASE,
)


def _normalize(text):
    normalized = str(text)
    if not _SYNONYM_CANDIDATE_RE.search(normalized):
        return normalized
    for pattern, canonical in _SYNONYM_RULES:
        normalized = pattern.sub(canonical, normalized)
    return normalized


# ============ BM25 IMPLEMENTATION ============
class BM25:
    """BM25 ranking algorithm for offline review search."""

    def __init__(self, k1=1.5, b=0.75):
        self.k1 = k1
        self.b = b
        self.corpus = []
        self.doc_lengths = []
        self.avgdl = 0.0
        self.idf = {}
        self.doc_freqs = defaultdict(int)
        self.N = 0
        self._term_freqs = []

    def tokenize(self, text):
        text = _normalize(str(text).lower())
        text = re.sub(r"[^\w\s]", " ", text)
        return [w for w in text.split() if len(w) >= 2 and w not in _STOPWORDS]

    def fit(self, documents):
        self.corpus = [self.tokenize(doc) for doc in documents]
        self.N = len(self.corpus)
        if self.N == 0:
            return
        self.doc_lengths = [len(doc) for doc in self.corpus]
        self.avgdl = sum(self.doc_lengths) / self.N or 1.0

        self._term_freqs = []
        for doc in self.corpus:
            tf = defaultdict(int)
            for word in doc:
                tf[word] += 1
            self._term_freqs.append(tf)
            for word in tf:
                self.doc_freqs[word] += 1

        for word, freq in self.doc_freqs.items():
            self.idf[word] = log((self.N - freq + 0.5) / (freq + 0.5) + 1)

    def score(self, query):
        query_tokens = self.tokenize(query)
        scores = []
        for idx in range(self.N):
            score = 0.0
            doc_len = self.doc_lengths[idx]
            term_freqs = self._term_freqs[idx]
            for token in query_tokens:
                if token in self.idf:
                    tf = term_freqs.get(token, 0)
                    idf = self.idf[token]
                    numerator = tf * (self.k1 + 1)
                    denominator = tf + self.k1 * (
                        1 - self.b + self.b * doc_len / self.avgdl
                    )
                    score += idf * numerator / denominator
            scores.append((idx, score))
        return sorted(scores, key=lambda x: x[1], reverse=True)

    def vocabulary(self):
        return list(self.idf.keys())


# ============ CSV / INDEX CACHE ============
_csv_cache = {}
_bm25_cache = {}


def _file_signature(filepath):
    stat = filepath.stat()
    return stat.st_mtime_ns, stat.st_size


def _load_csv_snapshot(filepath, attempts=3):
    signature = _file_signature(filepath)
    cached = _csv_cache.get(filepath)
    if cached and cached[0] == signature:
        return cached[1], signature

    for _ in range(attempts):
        before = _file_signature(filepath)
        with open(filepath, "r", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        after = _file_signature(filepath)
        if before == after:
            _csv_cache[filepath] = (after, rows)
            return rows, after
    raise OSError(f"File changed while reading: {filepath}")


def _load_rows_or_empty(filepath):
    try:
        return _load_csv_snapshot(filepath)[0]
    except (csv.Error, OSError, UnicodeDecodeError):
        return []


def _get_bm25(filepath, search_cols, data, signature=None, cache_variant=""):
    key = (filepath, tuple(search_cols), _INDEX_VERSION, cache_variant)
    if signature is None:
        cached_rows = _csv_cache.get(filepath)
        signature = (
            cached_rows[0]
            if cached_rows and cached_rows[1] is data
            else _file_signature(filepath)
        )
    cached = _bm25_cache.get(key)
    if cached and cached[0] == signature:
        return cached[1]

    documents = [
        " ".join(str(row.get(column, "")) for column in search_cols) for row in data
    ]
    index = BM25()
    index.fit(documents)
    _bm25_cache[key] = (signature, index)
    return index


# ============ SEARCH HELPERS ============
def _contains_phrase(text, phrase):
    if re.search(r"\w", phrase):
        return bool(re.search(r"(?<!\w)" + re.escape(phrase) + r"(?!\w)", text))
    return phrase in text


def _query_coverage(index, query):
    tokens = set(index.tokenize(query))
    if not tokens:
        return 0.0
    vocabulary = set(index.vocabulary())
    return sum(token in vocabulary for token in tokens) / len(tokens)


def _rewrite_query_for_domain(query, domain, index):
    if not domain or domain not in _DOMAIN_KEYWORDS:
        return query, []
    normalized = _normalize(query.lower())
    vocabulary = set(index.vocabulary())
    rewrites = []
    replacement_terms = []
    for keyword in _DOMAIN_KEYWORDS[domain]:
        if not _contains_phrase(normalized, keyword):
            continue
        if set(index.tokenize(keyword)) & vocabulary:
            continue
        replacement = _DOMAIN_QUERY_REWRITES.get(domain, {}).get(keyword)
        if replacement:
            rewrites.append(f"{keyword}->{replacement}")
            replacement_terms.append(replacement)
    if not replacement_terms:
        return query, []
    return f"{query} {' '.join(sorted(set(replacement_terms)))}", sorted(set(rewrites))


def _passes_threshold(index, query, threshold):
    ranked = index.score(query)
    top_score = ranked[0][1] if ranked else 0.0
    runner_up_score = ranked[1][1] if len(ranked) > 1 else 0.0
    return (
        top_score > threshold["min_score"]
        and _query_coverage(index, query) >= threshold["min_coverage"]
        and (
            threshold["min_margin"] <= 0
            or top_score - runner_up_score >= threshold["min_margin"]
        )
    )


def _suggest_terms(bm25, query, limit=6, threshold=None):
    if bm25 is None:
        return []
    query_tokens = set(bm25.tokenize(query))
    if not query_tokens:
        return []

    candidates = []
    for term in bm25.vocabulary():
        if term in query_tokens:
            continue
        similarity = max(
            difflib.SequenceMatcher(None, token, term).ratio()
            for token in query_tokens
        )
        if similarity >= 0.72 and (
            threshold is None or _passes_threshold(bm25, term, threshold)
        ):
            candidates.append((-similarity, -bm25.doc_freqs.get(term, 0), term))
    return [term for _, _, term in sorted(candidates)[:limit]]


def _project_row(row, columns):
    return {column: row.get(column, "") for column in columns if column in row}


def _valid_max_results(value):
    return not isinstance(value, bool) and isinstance(value, int) and 1 <= value <= 20


def _search_csv_detailed(
    filepath,
    search_cols,
    output_cols,
    query,
    max_results,
    threshold=None,
    routing_domain=None,
    row_filter=None,
    cache_variant="",
):
    if not filepath.exists():
        return [], None, {"reason": "missing-file"}

    try:
        data, signature = _load_csv_snapshot(filepath)
    except (csv.Error, OSError, UnicodeDecodeError):
        return (
            [],
            None,
            {
                "reason": "read-error",
                "error": f"Unable to read search data: {filepath.name}",
            },
        )

    if not data:
        return [], None, {"reason": "empty-data"}

    if row_filter is not None:
        data = [row for row in data if row_filter(row)]
        if not data:
            return [], None, {"reason": "empty-data"}

    bm25 = _get_bm25(filepath, search_cols, data, signature, cache_variant)
    search_query, rewrites = _rewrite_query_for_domain(query, routing_domain, bm25)
    ranked = bm25.score(search_query)
    threshold = threshold or _NO_THRESHOLD
    top_score = ranked[0][1] if ranked else 0.0
    runner_up_score = ranked[1][1] if len(ranked) > 1 else 0.0
    coverage = _query_coverage(bm25, search_query)
    abstain = (
        top_score <= threshold["min_score"]
        or coverage < threshold["min_coverage"]
        or (
            threshold["min_margin"] > 0
            and top_score - runner_up_score < threshold["min_margin"]
        )
    )

    results = []
    if not abstain:
        for idx, score in ranked[:max_results]:
            if score <= 0:
                continue
            results.append(_project_row(data[idx], output_cols))

    diagnostic = {
        "normalized_query": _normalize(query),
        "search_query": search_query,
        "query_rewrites": rewrites,
        "top_score": top_score,
        "runner_up_score": runner_up_score,
        "margin": top_score - runner_up_score,
        "token_coverage": coverage,
        "abstained": abstain,
        "reason": "low-confidence" if abstain else "matched",
    }
    return results, bm25, diagnostic


def detect_domain(query, return_scores=False):
    """Auto-detect the best review domain for a query (defaults to 'ux')."""
    query_lower = _normalize(query.lower())
    scores = {}
    for domain, keywords in _DOMAIN_KEYWORDS.items():
        total = 0.0
        for kw in keywords:
            if _contains_phrase(query_lower, kw):
                specificity = max(1, len(kw.split()))
                total += 2.0 * specificity
        scores[domain] = total

    ranked = sorted(
        scores.items(),
        key=lambda item: (item[1], -_DOMAIN_TIEBREAK_RANK.get(item[0], 999)),
        reverse=True,
    )
    best_domain, best_score = ranked[0]
    result = best_domain if best_score > 0 else "ux"

    if return_scores:
        runner_up = ranked[1][0] if len(ranked) > 1 and ranked[1][1] > 0 else None
        return result, runner_up
    return result


def resolve_domain(domain):
    if domain is None:
        return None
    return DOMAIN_ALIASES.get(domain, domain)


def search(query, domain=None, max_results=MAX_RESULTS):
    """Search UI/UX review guidelines in a specific or auto-detected review domain."""
    if not _valid_max_results(max_results):
        return {"error": "max_results must be an integer from 1 to 20", "domain": domain}

    auto_detected = domain is None
    runner_up = None
    if domain is None:
        search_domain, runner_up = detect_domain(query, return_scores=True)
    else:
        search_domain = resolve_domain(domain)
        if search_domain not in CSV_CONFIG:
            return {
                "error": f"Unknown domain: {domain}. Available: {', '.join(AVAILABLE_DOMAINS)}",
                "domain": domain,
            }

    config = CSV_CONFIG[search_domain]
    filepath = DATA_DIR / config["file"]
    if not filepath.exists():
        return {"error": f"File not found: {filepath}", "domain": search_domain}

    results, bm25, diagnostic = _search_csv_detailed(
        filepath,
        config["search_cols"],
        config["output_cols"],
        query,
        max_results,
        _SEARCH_THRESHOLDS[search_domain],
        search_domain,
    )

    if search_domain == "icons" and _contains_phrase(_normalize(query.lower()), "lucide"):
        results = []
        diagnostic.update({"abstained": True, "reason": "unsupported-library"})

    out = {
        "domain": search_domain,
        "query": query,
        "file": config["file"],
        "count": len(results),
        "results": results,
    }
    if auto_detected:
        out["auto_detected"] = True
        if runner_up:
            out["runner_up_domain"] = runner_up
    if diagnostic.get("error"):
        out["error"] = diagnostic["error"]
    if not results:
        out["suggestions"] = _suggest_terms(
            bm25, query, threshold=_SEARCH_THRESHOLDS[search_domain]
        )
    return out


# ============ STACK SEARCH ============
def _stack_query_requests_legacy(query, stack):
    normalized = _normalize(str(query or "").casefold())
    current_version = STACK_CURRENT_VERSIONS.get(stack)
    stack_name = _STACK_QUERY_NAMES.get(stack)
    if current_version is not None and stack_name is not None:
        matches = re.finditer(
            rf"\b(?:{stack_name})\s*(?:sdk|ui)?\s*(?:[@(]\s*)?(?:v(?:ersion)?\s*)?"
            rf"(\d+)(?:\.(\d+))?(?!\w)\s*\)?",
            normalized,
        )
        requested_versions = [
            tuple(int(value) for value in match.groups() if value is not None)
            for match in matches
        ]
        migration_intent = bool(
            re.search(
                r"\b(?:migrat\w*|upgrad\w*|replac\w*|instead|modern|current)\b",
                normalized,
            )
        )
        if requested_versions:
            if migration_intent and any(
                requested >= current_version[: len(requested)]
                for requested in requested_versions
            ):
                return False
            return all(
                requested < current_version[: len(requested)]
                for requested in requested_versions
            )
    if re.search(
        r"\b(?:migrat\w*|upgrad\w*|replac\w*|instead|modern|current)\b", normalized
    ):
        return False
    return bool(re.search(r"\b(?:legacy|deprecated)\b", normalized))


def _stack_row_filter(rows, query, stack):
    statuses = {row.get("Status", "unverified") for row in rows}
    has_legacy = "deprecated" in statuses
    requests_legacy = _stack_query_requests_legacy(query, stack)
    if has_legacy and requests_legacy:
        status_filter = lambda row: row.get("Status") == "deprecated"
        variant = "legacy-only"
    elif requests_legacy and stack in STACK_CURRENT_VERSIONS:
        return lambda row: False, "legacy-unavailable"
    elif "active" in statuses:
        status_filter = lambda row: row.get("Status") == "active"
        variant = "current-only"
    else:
        status_filter = lambda row: row.get("Status", "unverified") != "deprecated"
        variant = "non-legacy"

    if stack != "shadcn":
        return status_filter, variant

    normalized = _normalize(str(query or "").casefold())
    if "base ui" in normalized:
        requested_base = "base"
    elif "react aria" in normalized:
        requested_base = "aria"
    elif "radix" in normalized or "aschild" in normalized:
        requested_base = "radix"
    else:
        return status_filter, variant

    def matches_base(row):
        match = re.search(r"\bbase=([^;]+)", row.get("Applies To", "").casefold())
        bases = match.group(1).split("|") if match else []
        return status_filter(row) and requested_base in bases

    return matches_base, f"{variant};base={requested_base}"


def _exact_stack_identifier(rows, query, row_filter):
    identifier = str(query or "").strip()
    if len(identifier) < 6 or re.search(r"\s", identifier):
        return None
    pattern = re.compile(
        rf"(?<![A-Za-z0-9_]){re.escape(identifier)}(?![A-Za-z0-9_])", re.I
    )
    fields = ("Guideline", "Description", "Do", "Don't", "Code Good", "Code Bad")
    matches = [
        row
        for row in rows
        if row_filter(row) and any(pattern.search(row.get(field, "")) for field in fields)
    ]
    return matches[0] if len(matches) == 1 else None


def search_stack(query, stack, max_results=MAX_RESULTS):
    """Search stack-specific UI/UX review guidelines."""
    if not _valid_max_results(max_results):
        return {"error": "max_results must be an integer from 1 to 20", "stack": stack}
    if stack not in STACK_CONFIG:
        return {
            "error": f"Unknown stack: {stack}. Available: {', '.join(AVAILABLE_STACKS)}"
        }

    filepath = DATA_DIR / STACK_CONFIG[stack]["file"]
    if not filepath.exists():
        return {"error": f"Stack file not found: {filepath}", "stack": stack}

    rows = _load_rows_or_empty(filepath)
    row_filter, cache_variant = _stack_row_filter(rows, query, stack)
    threshold = _NO_THRESHOLD if cache_variant == "legacy-only" else _STACK_THRESHOLD
    exact = _exact_stack_identifier(rows, query, row_filter)
    if exact is not None:
        results = [_project_row(exact, _STACK_COLS["output_cols"])]
        bm25 = None
        diagnostic = {}
    else:
        results, bm25, diagnostic = _search_csv_detailed(
            filepath,
            _STACK_COLS["search_cols"],
            _STACK_COLS["output_cols"],
            query,
            max_results,
            threshold,
            row_filter=row_filter,
            cache_variant=cache_variant,
        )

    out = {
        "domain": "stack",
        "stack": stack,
        "query": query,
        "file": STACK_CONFIG[stack]["file"],
        "count": len(results),
        "results": results,
    }
    if diagnostic.get("error"):
        out["error"] = diagnostic["error"]
    if not results:
        out["suggestions"] = _suggest_terms(bm25, query, threshold=threshold)
    return out
