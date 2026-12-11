// Portable Baynex Runtime Error & Silent Anomaly Monitor SDK for Flutter / Native apps.
// Zero third-party dependencies (uses dart:async, dart:collection, dart:convert, dart:io, package:flutter).
//
// Features:
// - Captures FlutterError.onError and PlatformDispatcher.instance.onError while chaining existing handlers.
// - Explicit reportAnomaly(...) for silent failures (mic stall, stuck mode, watchdog timeouts, permission stalls).
// - Ring buffer of last 30 sanitized breadcrumbs.
// - Client-side per-fingerprint cooldown & strict fail-safe swallow (never crashes the host app, safe offline).
// - Native MethodChannel / EventChannel bridge hook for iOS Swift & Android Kotlin anomalies.

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';
import 'dart:ui';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

class BaynexErrorMonitorConfig {
  const BaynexErrorMonitorConfig({
    required this.projectId,
    required this.token,
    this.endpointBase = 'https://api.baynex.jp',
    this.environment = 'production',
    this.appVersion,
    this.buildNumber,
    this.osName,
    this.osVersion,
    this.deviceModel,
    this.deviceId,
    this.releaseSha,
    this.cooldown = const Duration(seconds: 60),
    this.requestTimeout = const Duration(seconds: 6),
    this.maxBreadcrumbs = 30,
    this.enabled = true,
  });

  final String projectId;
  final String token;
  final String endpointBase;
  final String environment;
  final String? appVersion;
  final String? buildNumber;
  final String? osName;
  final String? osVersion;
  final String? deviceModel;
  final String? deviceId;
  final String? releaseSha;
  final Duration cooldown;
  final Duration requestTimeout;
  final int maxBreadcrumbs;
  final bool enabled;
}

class BaynexBreadcrumb {
  const BaynexBreadcrumb({
    required this.at,
    required this.type,
    required this.message,
    this.data,
  });

  final DateTime at;
  final String type;
  final String message;
  final Map<String, Object?>? data;

  Map<String, Object?> toJson() => <String, Object?>{
    'at': at.toUtc().toIso8601String(),
    'type': type,
    'message': message,
    if (data != null && data!.isNotEmpty) 'data': data,
  };
}

typedef BaynexErrorSender = Future<void> Function(
  Uri uri,
  Map<String, String> headers,
  Map<String, Object?> payload,
);

class BaynexErrorMonitor {
  BaynexErrorMonitor._(this._config, {BaynexErrorSender? sender})
    : _sender = sender;

  static BaynexErrorMonitor? _instance;
  static BaynexErrorMonitor? get instance => _instance;

  final BaynexErrorMonitorConfig _config;
  final BaynexErrorSender? _sender;
  final ListQueue<BaynexBreadcrumb> _breadcrumbs = ListQueue<BaynexBreadcrumb>();
  final Map<String, DateTime> _lastSentByKey = <String, DateTime>{};
  int _inFlight = 0;
  static const int _maxConcurrent = 4;

  static final RegExp _sensitiveKeyPattern = RegExp(
    r'(passw(or)?d|secret|token|api[_-]?key|auth(orization)?|cookie|private[_-]?key|audio|pcm|wav|screenshot|image|transcript|email|phone|tel|address)',
    caseSensitive: false,
  );
  static final RegExp _bearerPattern = RegExp(
    r'\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}',
    caseSensitive: false,
  );
  static final RegExp _tokenPattern = RegExp(
    r'\b(bxem|bxfb|bm|rt|ghp|gho|sk)_[A-Za-z0-9_-]{12,}',
  );
  static final RegExp _emailPattern = RegExp(
    r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b',
  );

  /// Initialize singleton and install global Flutter + PlatformDispatcher handlers.
  /// Always chains any previously registered handlers.
  static BaynexErrorMonitor initialize(
    BaynexErrorMonitorConfig config, {
    bool installGlobalHandlers = true,
    BaynexErrorSender? sender,
  }) {
    final monitor = BaynexErrorMonitor._(config, sender: sender);
    _instance = monitor;
    if (installGlobalHandlers && config.enabled) {
      monitor._installGlobalHandlers();
    }
    return monitor;
  }

  void _installGlobalHandlers() {
    final previousFlutterError = FlutterError.onError;
    FlutterError.onError = (FlutterErrorDetails details) {
      try {
        unawaited(
          reportError(
            details.exception,
            details.stack,
            errorCode: 'FLUTTER_FRAMEWORK_ERROR',
            category: 'crash',
            severity: 'high',
            title: details.exceptionAsString(),
            location: details.library ?? details.context?.toDescription(),
            context: <String, Object?>{
              if (details.library != null) 'library': details.library,
              'silent': details.silent,
            },
          ),
        );
      } catch (_) {
        // Never allow monitor failures to break the host app.
      }
      if (previousFlutterError != null) {
        previousFlutterError(details);
      } else {
        FlutterError.presentError(details);
      }
    };

    final previousPlatformError = PlatformDispatcher.instance.onError;
    PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
      try {
        unawaited(
          reportError(
            error,
            stack,
            errorCode: 'UNHANDLED_PLATFORM_ERROR',
            category: 'crash',
            severity: 'critical',
            title: error.toString(),
          ),
        );
      } catch (_) {
        // Never throw from global error handler.
      }
      if (previousPlatformError != null) {
        return previousPlatformError(error, stack);
      }
      return false;
    };
  }

  /// Attach a native MethodChannel (e.g. 'jp.baynex.error_monitor/native') so iOS Swift
  /// or Android Kotlin layers can push silent anomalies or native crashes straight to Baynex.
  void attachNativeMethodChannel(
    MethodChannel channel, {
    String methodName = 'reportNativeAnomaly',
  }) {
    channel.setMethodCallHandler((MethodCall call) async {
      if (call.method != methodName) return null;
      try {
        final raw = call.arguments;
        if (raw is! Map) return null;
        final map = Map<String, Object?>.from(raw);
        final source = _stringOr(map['source']) ?? _defaultNativeSource();
        await reportAnomaly(
          errorCode: _stringOr(map['errorCode']) ?? 'NATIVE_ANOMALY',
          title: _stringOr(map['title']) ?? 'ネイティブ側異常を検知',
          message: _stringOr(map['message']) ?? 'Native layer reported an anomaly',
          category: _stringOr(map['category']) ?? 'silent_anomaly',
          severity: _stringOr(map['severity']) ?? 'high',
          source: source,
          selfRecovered: map['selfRecovered'] == true,
          location: _stringOr(map['location']),
          stackTrace: _stringOr(map['stackTrace']),
          context: map['context'] is Map
              ? Map<String, Object?>.from(map['context']! as Map)
              : null,
        );
      } catch (_) {
        // Swallow all monitor errors.
      }
      return null;
    });
  }

  /// Record a breadcrumb into the bounded ring buffer (max 30).
  void recordBreadcrumb(
    String type,
    String message, {
    Map<String, Object?>? data,
  }) {
    try {
      while (_breadcrumbs.length >= _config.maxBreadcrumbs) {
        _breadcrumbs.removeFirst();
      }
      _breadcrumbs.addLast(
        BaynexBreadcrumb(
          at: DateTime.now().toUtc(),
          type: _sanitizeText(type, 40),
          message: _sanitizeText(message, 280),
          data: data == null ? null : _sanitizeMap(data),
        ),
      );
    } catch (_) {
      // Never throw.
    }
  }

  List<Map<String, Object?>> snapshotBreadcrumbs() =>
      _breadcrumbs.map((b) => b.toJson()).toList(growable: false);

  /// Report a caught or uncaught exception / crash.
  Future<void> reportError(
    Object error,
    StackTrace? stackTrace, {
    required String errorCode,
    String category = 'crash',
    String severity = 'high',
    String? source,
    String? title,
    String? location,
    bool selfRecovered = false,
    Map<String, Object?>? context,
  }) async {
    await _sendEvent(
      source: source ?? 'flutter',
      category: category,
      severity: severity,
      errorCode: errorCode,
      title: title ?? error.toString(),
      message: error.toString(),
      selfRecovered: selfRecovered,
      location: location,
      stackTrace: stackTrace?.toString(),
      context: context,
    );
  }

  /// Report a silent anomaly (e.g. microphone buffer stall, stuck state machine, watchdog timeout).
  Future<void> reportAnomaly({
    required String errorCode,
    required String title,
    required String message,
    String category = 'silent_anomaly',
    String severity = 'high',
    String? source,
    bool selfRecovered = false,
    String? location,
    String? stackTrace,
    Map<String, Object?>? context,
  }) async {
    await _sendEvent(
      source: source ?? _defaultNativeSource(),
      category: category,
      severity: severity,
      errorCode: errorCode,
      title: title,
      message: message,
      selfRecovered: selfRecovered,
      location: location,
      stackTrace: stackTrace,
      context: context,
    );
  }

  Future<void> _sendEvent({
    required String source,
    required String category,
    required String severity,
    required String errorCode,
    required String title,
    required String message,
    required bool selfRecovered,
    String? location,
    String? stackTrace,
    Map<String, Object?>? context,
  }) async {
    if (!_config.enabled || _config.token.isEmpty || _config.projectId.isEmpty) {
      return;
    }
    if (_inFlight >= _maxConcurrent) return;

    final cooldownKey = '$source|$category|$errorCode|${location ?? ''}';
    final now = DateTime.now().toUtc();
    final lastSent = _lastSentByKey[cooldownKey];
    if (lastSent != null && now.difference(lastSent) < _config.cooldown) {
      return;
    }
    _lastSentByKey[cooldownKey] = now;
    if (_lastSentByKey.length > 128) {
      _lastSentByKey.remove(_lastSentByKey.keys.first);
    }

    final payload = <String, Object?>{
      'source': source,
      'category': category,
      'severity': severity,
      'errorCode': _sanitizeText(errorCode, 120),
      'title': _sanitizeText(title, 160),
      'message': _sanitizeText(message, 1800),
      'environment': _config.environment,
      'selfRecovered': selfRecovered,
      'occurredAt': now.toIso8601String(),
      if (_config.appVersion != null) 'appVersion': _config.appVersion,
      if (_config.buildNumber != null) 'buildNumber': _config.buildNumber,
      'osName': _config.osName ?? _detectOsName(),
      if (_config.osVersion != null) 'osVersion': _config.osVersion,
      if (_config.deviceModel != null) 'deviceModel': _config.deviceModel,
      if (_config.deviceId != null) 'deviceId': _config.deviceId,
      if (_config.releaseSha != null) 'releaseSha': _config.releaseSha,
      if (location != null && location.isNotEmpty)
        'location': _sanitizeText(location, 220),
      if (stackTrace != null && stackTrace.isNotEmpty)
        'stackTrace': _sanitizeText(stackTrace, 6000),
      'breadcrumbs': snapshotBreadcrumbs(),
      if (context != null && context.isNotEmpty) 'context': _sanitizeMap(context),
    };

    final base = _config.endpointBase.replaceFirst(RegExp(r'/+$'), '');
    final uri = Uri.parse(
      '$base/api/v2/projects/${Uri.encodeComponent(_config.projectId)}/runtime-errors',
    );
    final headers = <String, String>{
      'content-type': 'application/json; charset=utf-8',
      'authorization': 'Bearer ${_config.token}',
    };

    _inFlight += 1;
    try {
      if (_sender != null) {
        await _sender(uri, headers, payload).timeout(_config.requestTimeout);
      } else {
        await _defaultPost(uri, headers, payload);
      }
    } catch (_) {
      // Offline / DNS / timeout errors are intentionally swallowed so the host app never crashes.
    } finally {
      _inFlight -= 1;
    }
  }

  Future<void> _defaultPost(
    Uri uri,
    Map<String, String> headers,
    Map<String, Object?> payload,
  ) async {
    final client = HttpClient()..connectionTimeout = _config.requestTimeout;
    try {
      final request = await client.postUrl(uri).timeout(_config.requestTimeout);
      headers.forEach((k, v) => request.headers.set(k, v));
      request.add(utf8.encode(jsonEncode(payload)));
      final response = await request.close().timeout(_config.requestTimeout);
      await response.drain<void>().timeout(_config.requestTimeout);
    } finally {
      client.close(force: true);
    }
  }

  static String _defaultNativeSource() {
    if (kIsWeb) return 'web';
    if (Platform.isIOS) return 'native_ios';
    if (Platform.isAndroid) return 'native_android';
    return 'flutter';
  }

  static String _detectOsName() {
    if (kIsWeb) return 'web';
    if (Platform.isIOS) return 'ios';
    if (Platform.isAndroid) return 'android';
    if (Platform.isMacOS) return 'macos';
    return 'unknown';
  }

  static String? _stringOr(Object? value) =>
      value is String && value.trim().isNotEmpty ? value.trim() : null;

  static String _sanitizeText(String input, int maxChars) {
    var out = input
        .replaceAll('\u0000', '')
        .replaceAll(_bearerPattern, '[REDACTED_AUTH]')
        .replaceAll(_tokenPattern, '[REDACTED_TOKEN]')
        .replaceAll(_emailPattern, '[REDACTED_EMAIL]')
        .trim();
    if (out.length > maxChars) {
      out = '${out.substring(0, maxChars - 1)}…';
    }
    return out;
  }

  static Map<String, Object?> _sanitizeMap(Map<String, Object?> input) {
    final out = <String, Object?>{};
    var count = 0;
    for (final entry in input.entries) {
      if (count >= 24) break;
      final key = entry.key.trim();
      if (key.isEmpty) continue;
      count += 1;
      if (_sensitiveKeyPattern.hasMatch(key)) {
        out[key] = '[REDACTED]';
      } else if (entry.value is String) {
        out[key] = _sanitizeText(entry.value! as String, 300);
      } else if (entry.value is num || entry.value is bool || entry.value == null) {
        out[key] = entry.value;
      } else if (entry.value is Map) {
        out[key] = _sanitizeMap(Map<String, Object?>.from(entry.value! as Map));
      } else {
        out[key] = _sanitizeText(entry.value.toString(), 200);
      }
    }
    return out;
  }
}
