// Baynex telemetry privacy core for Dart. No dependencies.
// The rules mirror the server core (telemetry/privacy.mjs); one shared corpus tests both.
//
//   1. Free text is masked by pattern.
//   2. Structured fields are kept only when their key is on the allowlist and
//      their value looks like code, never prose.

class BaynexPrivacy {
  const BaynexPrivacy._();

  static const int maxScanChars = 16000;

  static const String _value =
      r'''"(?:[^"\\]|\\.){0,2000}"|'(?:[^'\\]|\\.){0,2000}'|[^\s,;&)}\]]{1,2000}''';
  static const String _strongKeys =
      r'password|passwd|passphrase|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|session[_-]?id|session|cookie|email|e-mail|phone(?:[_-]?number)?|address|postal[_-]?code|birth(?:day|date)|(?:first|last|full|family|given|user|display|nick|real|student|coach|parent|customer|member)[_-]?name|card[_-]?number|transcript';
  static const String _exactKeys =
      'pwd|otp|pin|cvc|cvv|card|mail|tel|mobile|addr|zip|dob|name|kana|comment|memo|note|bio|prompt|query|body|input|content|text|value';
  static const String _jaLabels =
      '氏名|お?名前|姓名|フリガナ|ふりがな|ユーザー名|生徒名?|受講者名?|講師名|コーチ名|保護者名?|住所|電話番号|電話|携帯番号|携帯|メールアドレス|メール|生年月日|誕生日|パスワード|暗証番号|認証コード|カード番号|口座番号|本文|コメント|メモ|自由記述|入力内容|入力値|相談内容|質問内容';
  static const String _cjk = r'[\p{Script=Han}\p{Script=Katakana}々ヶー]';

  static final RegExp _invisible = RegExp(
    r'[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060\uFEFF]',
  );
  static final RegExp _fullwidth = RegExp(
    r'[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uFF20\uFF0E\uFF0D\uFF3F\uFF0B]',
  );

  // Order matters: credentials, links, labelled values, people, then bare numbers.
  static final List<(RegExp, String Function(Match))> _rules = [
    _fixed(
      r'-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,8000}?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)',
      '[REDACTED_KEY]',
    ),
    _fixed(
      r'data:[a-z0-9.+-]{1,40}/[a-z0-9.+-]{1,60}(?:;[a-z0-9=._-]{1,60}){0,4};base64,[A-Za-z0-9+/=_-]*',
      '[REDACTED_BINARY]',
      ignoreCase: true,
    ),
    (
      RegExp(
        r'''\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-goog-api-key|x-amz-security-token)\b["']?\s*[:=]\s*[^\r\n]*''',
        caseSensitive: false,
      ),
      (m) => '${m[1]}: [REDACTED_AUTH]',
    ),
    _fixed(
      r'\b(?:Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}',
      '[REDACTED_AUTH]',
      ignoreCase: true,
    ),
    _fixed(
      r'\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,}){1,4}',
      '[REDACTED_JWT]',
    ),
    _fixed(
      r'\b(?:bxem|bxfb|bm|rt|gh[pousr]|github_pat|glpat|npm|hf|whsec|(?:sk|pk|rk)_(?:live|test))[_-][A-Za-z0-9_-]{12,}',
      '[REDACTED_TOKEN]',
    ),
    _fixed(
      r'\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{16,}|xox[abeoprs]-[0-9A-Za-z-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})',
      '[REDACTED_TOKEN]',
    ),
    _fixed(
      r'\b(?:cus|pi|pm|ch|card|cs|sub|si|in|seti|src|tok|acct|evt|py|re|txn|ba)_(?:(?:test|live)_)?[A-Za-z0-9]{14,}(?:_secret_[A-Za-z0-9]+)?',
      '[REDACTED_PAYMENT_ID]',
    ),
    (
      RegExp(
        r'''\b([a-z][a-z0-9+.-]{1,20}://)([^\s"'<>`）」、。]+)''',
        caseSensitive: false,
      ),
      _maskUrl,
    ),
    _fixed(
      r'[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,6}',
      '[REDACTED_EMAIL]',
    ),
    (
      RegExp(r'''([?&][A-Za-z0-9_.[\]-]{1,80}=)(?!\[REDACTED)[^&\s#"']+'''),
      (m) => '${m[1]}[REDACTED]',
    ),
    (
      RegExp(
        '(?<![A-Za-z0-9])([A-Za-z0-9_.-]{0,40}(?:$_strongKeys))(["\']?\\s*[:=]\\s*)(?!\\[REDACTED)(?:$_value)',
        caseSensitive: false,
      ),
      (m) => '${m[1]}${m[2]}[REDACTED]',
    ),
    (
      RegExp(
        '(?<![A-Za-z0-9_.-])($_exactKeys)(["\']?\\s*[:=]\\s*)(?!\\[REDACTED)(?:$_value)',
        caseSensitive: false,
      ),
      (m) => '${m[1]}${m[2]}[REDACTED]',
    ),
    (
      RegExp(
        '($_jaLabels)(\\s*[:=：＝「]\\s*)(?!\\[REDACTED)[^\\s、。,;)）」]{1,2000}',
      ),
      (m) => '${m[1]}${m[2]}[REDACTED]',
    ),
    _fixed(r'〒\s*\d{3}\s*[-ー−]?\s*\d{4}', '[REDACTED_ADDRESS]'),
    _fixed(
      r'''(?:東京都|北海道|大阪府|京都府|(?:神奈川|和歌山|鹿児島|\p{Script=Han}{2})県)[^\s、。,;"'）)]{1,60}''',
      '[REDACTED_ADDRESS]',
      unicode: true,
    ),
    _fixed(
      '$_cjk{1,12}(?:さん|さま|くん|ちゃん|先生|コーチ)',
      '[REDACTED_NAME]',
      unicode: true,
    ),
    _fixed(
      '$_cjk{0,11}(?![仕同模多一異])$_cjk様(?![子式々相])',
      '[REDACTED_NAME]',
      unicode: true,
    ),
    _fixed(
      r'\b(?:Mr|Mrs|Ms|Dr)\.?\s+[A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?',
      '[REDACTED_NAME]',
    ),
    (
      RegExp(
        r'\b(user|student|coach|customer|member|parent|teacher)\s+[A-Z][a-z]{1,30}\s+[A-Z][a-z]{1,30}',
      ),
      (m) => '${m[1]} [REDACTED_NAME]',
    ),
    (
      RegExp(r'(?<!\d)[3-6]\d{3}[ -]?\d{4}[ -]?\d{4}[ -]?\d{1,7}(?!\d)'),
      (m) => _luhnValid(m[0]!.replaceAll(RegExp(r'\D'), ''))
          ? '[REDACTED_CARD]'
          : m[0]!,
    ),
    _fixed(
      r'(?<![\d.])(?:\+\d{1,3}[\s-]?(?:\(0\))?|\(?0)\d{1,4}\)?[\s-]?\d{1,4}[\s-]?\d{3,4}(?!\d)',
      '[REDACTED_PHONE]',
    ),
    _fixed(r'(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}(?!\d)', '[REDACTED_ID]'),
    _fixed(
      r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b',
      '<uuid>',
      ignoreCase: true,
    ),
    _fixed(r'(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])', '[REDACTED_IP]'),
    _fixed(
      r'(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![0-9a-f:])',
      '[REDACTED_IP]',
      ignoreCase: true,
    ),
    _fixed(r'[A-Za-z0-9+/]{100,}={0,2}', '[REDACTED_BINARY]'),
    _fixed(r'\b[0-9a-f]{32,}\b', '[REDACTED_HEX]', ignoreCase: true),
    _fixed(
      r'(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{0,200}\d)(?=[A-Za-z0-9_-]{0,200}[a-z])(?=[A-Za-z0-9_-]{0,200}[A-Z])[A-Za-z0-9_-]{32,}',
      '[REDACTED_TOKEN]',
    ),
    (
      RegExp(r'''(/(?:Users|home)/|[A-Z]:\\Users\\)[^/\\\s:"')]+'''),
      (m) => '${m[1]}<user>',
    ),
    _fixed(r'\d{7,}', '[NUM]'),
    // Parsers quote the value they refused; a quoted Japanese sentence is what
    // somebody wrote.
    (
      RegExp(
        r'(["“])(?=[^"“”\n]{0,400}\p{Script=Hiragana})[^"“”\n]{8,400}(["”])',
        unicode: true,
      ),
      (m) => '${m[1]}[TEXT]${m[2]}',
    ),
  ];

  static (RegExp, String Function(Match)) _fixed(
    String pattern,
    String replacement, {
    bool ignoreCase = false,
    bool unicode = false,
  }) => (
    RegExp(pattern, caseSensitive: !ignoreCase, unicode: unicode),
    (_) => replacement,
  );

  static bool _luhnValid(String digits) {
    var sum = 0;
    for (var i = 0; i < digits.length; i++) {
      var n = int.parse(digits[digits.length - 1 - i]);
      if (i.isOdd) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    return sum % 10 == 0;
  }

  static String _maskUrl(Match match) {
    final rest = match[2]!;
    final trailing = RegExp(r'[.,;:)]+$').firstMatch(rest)?[0] ?? '';
    final body = rest.substring(0, rest.length - trailing.length);
    final cut = body.indexOf(RegExp('[?#]'));
    final beforeQuery = cut < 0 ? body : body.substring(0, cut);
    final slash = beforeQuery.indexOf('/');
    final authority = slash < 0 ? beforeQuery : beforeQuery.substring(0, slash);
    final path = slash < 0 ? '' : beforeQuery.substring(slash);
    final host = authority.substring(authority.lastIndexOf('@') + 1);
    return '${match[1]}$host${pathPattern(path)}${cut < 0 ? '' : '?[REDACTED_QUERY]'}$trailing';
  }

  /// Masks free text such as an exception message.
  static String text(String? value, [int maxChars = 2000]) {
    if (value == null || value.isEmpty) return '';
    var out = value.length > maxScanChars
        ? value.substring(0, maxScanChars)
        : value;
    out = out
        .replaceAll(_invisible, '')
        .replaceAllMapped(
          _fullwidth,
          (m) => String.fromCharCode(m[0]!.codeUnitAt(0) - 0xFEE0),
        );
    for (final (pattern, replace) in _rules) {
      out = out.replaceAllMapped(pattern, replace);
    }
    out = out.trim();
    final runes = out.runes;
    if (runes.length > maxChars) {
      out = '${String.fromCharCodes(runes.take(maxChars - 1))}…';
    }
    return out;
  }

  /// Collapses ids and user-supplied segments so a path names a route.
  static String pathPattern(String path) => path
      .split('/')
      .map((segment) {
        if (segment.isEmpty || RegExp(r'^[:{<$]').hasMatch(segment)) {
          return segment;
        }
        if (RegExp(r'[^\x21-\x7E]|%|@').hasMatch(segment)) return ':text';
        if (RegExp(r'^\d+$').hasMatch(segment)) return ':id';
        if (RegExp(
          r'^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,})$',
          caseSensitive: false,
        ).hasMatch(segment)) {
          return ':id';
        }
        final fileName = RegExp(
          r'^[A-Za-z0-9_$.-]{1,100}\.(?:[cm]?[jt]sx?|dart|swift|kt|java|html|css|json)(?::\d{1,7}){0,2}$',
        ).hasMatch(segment);
        if (segment.length >= 16 &&
            segment.contains(RegExp(r'\d')) &&
            !fileName) {
          return ':id';
        }
        return segment;
      })
      .join('/');

  /// `GET /users/42?q=x` becomes `GET /users/:id`; prose becomes null.
  static String? route(String? value) {
    final match = RegExp(
      r'^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|QUEUE|CRON|RPC)\s+)?(\S+)$',
      caseSensitive: false,
    ).firstMatch(value?.trim() ?? '');
    if (match == null) return null;
    final bare = match[2]!
        .replaceFirst(
          RegExp(r'^[a-z][a-z0-9+.-]*://[^/]+', caseSensitive: false),
          '',
        )
        .split(RegExp('[?#]'))
        .first;
    final path = pathPattern(bare);
    if (path.isEmpty || RegExp(r'[^\x21-\x7E]').hasMatch(path)) return null;
    final out = '${match[1] == null ? '' : '${match[1]!.toUpperCase()} '}$path';
    return out.length > 200 ? out.substring(0, 200) : out;
  }

  static final RegExp _codeLike = RegExp(
    r'^[A-Za-z0-9_<:/$#{[][A-Za-z0-9_.:/<>{}$#+,[\]*=-]*$',
  );

  /// True for identifiers and codes; false for anything typed as a sentence.
  static bool isCodeLike(String value, [int maxChars = 160]) =>
      value.isNotEmpty &&
      value.length <= maxChars &&
      _codeLike.hasMatch(value) &&
      !text(value, maxChars).contains('[REDACTED');

  static const Set<String> allowedFieldKeys = {
    'action', 'appId', 'attempt', 'attempts', 'batchSize', 'bufferCount', //
    'buildRequestId', 'bundleId', 'bytes', 'cause', 'channel', 'code',
    'component', 'connected', 'consecutiveFailures', 'count', 'cron',
    'dispatchTaskId', 'durationMs', 'elapsedMs', 'errorCode', 'errorName',
    'failed', 'feature', 'frames', 'from', 'grpcCode', 'hostId', 'httpStatus',
    'job', 'jobName', 'key', 'kind', 'lastError', 'library', 'limit',
    'maxAttempts', 'method', 'mode', 'model', 'modelRequests', 'modelTokens',
    'networkType', 'online', 'operation', 'phase', 'platform', 'provider',
    'queue', 'reason', 'recoveryAttempted', 'repository', 'result',
    'retryable', 'route', 'rpc', 'runId', 'sampleRate', 'screen', 'silent',
    'sizeBytes', 'sourceWorkItemId', 'stage', 'stallDurationMs', 'state',
    'status', 'statusCode', 'step', 'subsystem', 'targetBranch', 'taskId',
    'threshold', 'timeoutMs', 'to', 'type', 'upstream', 'upstreamName',
    'version',
  };
  static const Set<String> _idKeys = {
    'appId', 'buildRequestId', 'dispatchTaskId', 'hostId', 'runId', //
    'sourceWorkItemId', 'taskId',
  };

  /// Keeps allowlisted keys with code-like values. `metrics` may carry
  /// project-defined numbers. Everything else is dropped.
  static Map<String, Object?> fields(
    Map<String, Object?>? input, {
    int maxKeys = 32,
  }) {
    final out = <String, Object?>{};
    for (final MapEntry(:key, :value) in (input ?? const {}).entries) {
      if (value == null || out.length >= maxKeys) continue;
      if (key == 'metrics' && value is Map) {
        final metrics = <String, Object?>{
          for (final entry in value.entries.take(20))
            if (RegExp(r'^[a-z][A-Za-z0-9_]{0,39}$').hasMatch('${entry.key}') &&
                _isSafeNumber(entry.value))
              '${entry.key}': entry.value,
        };
        if (metrics.isNotEmpty) out['metrics'] = metrics;
        continue;
      }
      if (!allowedFieldKeys.contains(key)) continue;
      if (value is bool || _isSafeNumber(value)) {
        out[key] = value;
      } else if (value is String && value.trim().isNotEmpty) {
        out[key] = _fieldText(key, value.trim());
      }
    }
    return out;
  }

  static bool _isSafeNumber(Object? value) =>
      value is num && value.isFinite && value.abs() < 1e9;

  static String _fieldText(String key, String value) {
    if (key == 'route' || key == 'operation') return route(value) ?? '[TEXT]';
    if (_idKeys.contains(key) &&
        RegExp(r'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$').hasMatch(value)) {
      return value;
    }
    return isCodeLike(value) ? value : '[TEXT]';
  }

  static const Set<String> breadcrumbTypes = {
    'navigation', 'ui', 'http', 'rpc', 'lifecycle', 'connectivity', //
    'state', 'audio', 'video', 'watchdog', 'job', 'queue', 'db', 'event',
  };

  /// An event name or `METHOD /route 503`; prose becomes `[TEXT]`.
  static String breadcrumb(String message) {
    final value = message.trim();
    if (value.isEmpty) return '';
    final http = RegExp(r'^([A-Z]{3,7} \S+)(?: (\d{3}))?$').firstMatch(value);
    final httpRoute = http == null ? null : route(http[1]);
    if (httpRoute != null) {
      return '$httpRoute${http![2] == null ? '' : ' ${http[2]}'}';
    }
    if (value.startsWith('/')) return route(value) ?? '[TEXT]';
    return isCodeLike(value, 120) ? value : '[TEXT]';
  }

  static final RegExp _frame = RegExp(
    r'^(?:at\s+\S.*|#\d+\s+\S.*|<asynchronous suspension>|\d+\s+\S+\s+0x[0-9a-f]+\s+\S.*|(?:package|dart):\S+\s+\d+:\d+\s+\S.*|File "[^"]+", line \d+, in \S+|[\w$.<>/]*@\S+:\d+:\d+)$',
    caseSensitive: false,
  );

  /// Keeps call frames only: other lines repeat the exception message.
  static String? stack(String? value, {int maxFrames = 60}) {
    if (value == null || value.trim().isEmpty) return null;
    final frames = <String>[];
    for (final raw in value.split(RegExp(r'\r?\n'))) {
      final line = raw.trim();
      final cause = RegExp(r'^Caused by:\s*([\w.$]+)').firstMatch(line);
      if (cause != null) {
        frames.add('Caused by: ${cause[1]}');
      } else if (_frame.hasMatch(line)) {
        frames.add(text(line, 400));
      }
      if (frames.length >= maxFrames) break;
    }
    if (frames.isEmpty) return null;
    final joined = frames.join('\n');
    return joined.length > 6000 ? joined.substring(0, 6000) : joined;
  }
}
