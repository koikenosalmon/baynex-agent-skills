// Baynex runtime error and silent anomaly SDK for Flutter / native apps.
// No third-party packages. Copy it together with baynex_telemetry.dart and baynex_telemetry_privacy.dart.
//
// - Captures FlutterError.onError and PlatformDispatcher.onError and keeps existing handlers.
// - reportAnomaly(...) for silent failures (mic stall, stuck state, watchdog, permission deadlock).
// - Ring buffer of the last 30 events: screens, UI action kinds, HTTP/RPC status, connectivity. No user input.
// - Reports made offline or just before a crash are kept, already masked, and sent on the next launch.
// - Never throws into the app and never blocks it.

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'baynex_telemetry.dart';
import 'baynex_telemetry_privacy.dart';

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
    this.requestTimeout = const Duration(seconds: 10),
    this.maxBreadcrumbs = 30,
    this.enabled = true,
    this.readPending,
    this.writePending,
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

  /// Optional storage for unsent reports, for example SharedPreferences.
  /// The stored text is already masked.
  final Future<String?> Function()? readPending;
  final Future<void> Function(String value)? writePending;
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

typedef BaynexErrorSender =
    Future<void> Function(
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
  final ListQueue<BaynexBreadcrumb> _breadcrumbs =
      ListQueue<BaynexBreadcrumb>();
  final Map<String, DateTime> _lastSentByKey = <String, DateTime>{};

  static const int _maxPending = 20;
  final Map<String, int> _suppressedByKey = <String, int>{};
  final List<Map<String, Object?>> _pending = <Map<String, Object?>>[];
  Future<void>? _flushing;
  BaynexCorrelation? _correlation;

  /// The user action in progress. Set it when an action starts so that the
  /// request, the server log and a later error share one traceId.
  BaynexCorrelation get correlation =>
      _correlation ??= BaynexCorrelation.start();
  BaynexCorrelation startTrace() => _correlation = BaynexCorrelation.start();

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
    if (config.enabled) unawaited(monitor.flushPending());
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
            context: <String, Object?>{'silent': details.silent},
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
          message:
              _stringOr(map['message']) ?? 'Native layer reported an anomaly',
          category: _stringOr(map['category']) ?? 'silent_anomaly',
          severity: _stringOr(map['severity']) ?? 'high',
          source: source,
          selfRecovered: map['selfRecovered'] == true,
          location: _stringOr(map['location']),
          errorClass: _stringOr(map['errorClass']),
          route: _stringOr(map['route']),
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
          type: BaynexPrivacy.breadcrumbTypes.contains(type) ? type : 'event',
          message: BaynexPrivacy.breadcrumb(message),
          data: data == null ? null : BaynexPrivacy.fields(data, maxKeys: 12),
        ),
      );
    } catch (_) {
      // Never throw.
    }
  }

  /// [kind] is the gesture (`tap`, `submit`), [target] a widget key. Never pass
  /// a label or a typed value.
  void recordUiAction(String kind, String target) =>
      recordBreadcrumb('ui', target, data: {'action': kind});

  void recordHttp(String method, String path, int status, {int? durationMs}) =>
      recordBreadcrumb(
        'http',
        '$method $path $status',
        data: {'status': status, 'durationMs': durationMs},
      );

  void recordRpc(String name, String grpcCode, {int? durationMs}) =>
      recordBreadcrumb(
        'rpc',
        name,
        data: {'grpcCode': grpcCode, 'durationMs': durationMs},
      );

  void recordConnectivity(String networkType, {required bool online}) =>
      recordBreadcrumb(
        'connectivity',
        online ? 'online' : 'offline',
        data: {'networkType': networkType},
      );

  void recordLifecycle(String state) => recordBreadcrumb('lifecycle', state);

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
    String? errorClass,
    String? route,
    BaynexCorrelation? correlation,
    Map<String, Object?>? context,
  }) async {
    await _sendEvent(
      errorClass: errorClass,
      route: route,
      correlation: correlation,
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
    String? errorClass,
    String? route,
    BaynexCorrelation? correlation,
    Map<String, Object?>? context,
  }) async {
    await _sendEvent(
      errorClass: errorClass,
      route: route,
      correlation: correlation,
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
    String? errorClass,
    String? route,
    BaynexCorrelation? correlation,
    Map<String, Object?>? context,
  }) async {
    if (!_config.enabled ||
        _config.token.isEmpty ||
        _config.projectId.isEmpty) {
      return;
    }
    final cooldownKey = '$source|$category|$errorCode|${location ?? ''}';
    final now = DateTime.now().toUtc();
    final lastSent = _lastSentByKey[cooldownKey];
    if (lastSent != null && now.difference(lastSent) < _config.cooldown) {
      _suppressedByKey.update(cooldownKey, (n) => n + 1, ifAbsent: () => 1);
      return;
    }
    // Reports held back by the cooldown are counted on the next one.
    final repeatCount = (_suppressedByKey.remove(cooldownKey) ?? 0) + 1;
    _lastSentByKey.remove(cooldownKey);
    _lastSentByKey[cooldownKey] = now;
    if (_lastSentByKey.length > 128) {
      final oldest = _lastSentByKey.keys.first;
      _lastSentByKey.remove(oldest);
      _suppressedByKey.remove(oldest);
    }

    final ids = correlation ?? this.correlation;
    final cleanLocation = BaynexPrivacy.text(location, 220);
    final cleanRoute = BaynexPrivacy.route(route);
    final cleanStack = BaynexPrivacy.stack(stackTrace);
    final cleanContext = BaynexPrivacy.fields(context);
    final payload = <String, Object?>{
      'source': source,
      'category': category,
      'severity': severity,
      'errorCode': BaynexPrivacy.text(errorCode, 120),
      'errorClass': ?errorClass,
      'title': BaynexPrivacy.text(title, 160),
      'message': BaynexPrivacy.text(message, 1800),
      'environment': _config.environment,
      'platform': _detectOsName(),
      'selfRecovered': selfRecovered,
      'occurredAt': now.toIso8601String(),
      'traceId': ids.traceId,
      'sessionId': ids.sessionId,
      if (repeatCount > 1) 'repeatCount': repeatCount,
      'appVersion': ?_config.appVersion,
      'buildNumber': ?_config.buildNumber,
      'osName': _config.osName ?? _detectOsName(),
      'osVersion': ?_config.osVersion,
      'deviceModel': ?_config.deviceModel,
      'deviceId': ?_config.deviceId,
      'releaseSha': ?_config.releaseSha,
      if (cleanLocation.isNotEmpty) 'location': cleanLocation,
      'route': ?cleanRoute,
      'stackTrace': ?cleanStack,
      'breadcrumbs': snapshotBreadcrumbs(),
      if (cleanContext.isNotEmpty) 'context': cleanContext,
    };

    // Store first: a crash can end the process before the request leaves.
    _pending.add(payload);
    while (_pending.length > _maxPending) {
      _pending.removeAt(0);
    }
    await _savePending();
    await flushPending();
  }

  /// Sends unsent reports, oldest first, and stops at the first failure.
  Future<void> flushPending() =>
      _flushing ??= _flush().whenComplete(() => _flushing = null);

  Future<void> _flush() async {
    try {
      await _restore();
      while (_pending.isNotEmpty) {
        final payload = _pending.first;
        await _post(payload);
        _pending.remove(payload);
        await _savePending();
      }
    } catch (_) {
      // Offline, DNS or timeout: the report stays queued for the next flush.
    }
  }

  Future<void>? _restoring;

  /// Loads reports left by the previous launch once, ahead of new ones.
  Future<void> _restore() => _restoring ??= () async {
    try {
      final stored = await _config.readPending?.call();
      if (stored == null || stored.isEmpty) return;
      _pending.insertAll(0, [
        for (final row in jsonDecode(stored) as List)
          if (row is Map) row.cast<String, Object?>(),
      ]);
    } catch (_) {
      // Unreadable storage is discarded; new reports are not affected.
    }
  }();

  Future<void> _savePending() async {
    try {
      await _restore();
      await _config.writePending?.call(jsonEncode(_pending));
    } catch (_) {
      // A storage failure only costs the retry, never the app.
    }
  }

  Future<void> _post(Map<String, Object?> payload) async {
    final base = _config.endpointBase.replaceFirst(RegExp(r'/+$'), '');
    final uri = Uri.parse(
      '$base/api/v2/projects/${Uri.encodeComponent(_config.projectId)}/runtime-errors',
    );
    final headers = <String, String>{
      'content-type': 'application/json; charset=utf-8',
      'authorization': 'Bearer ${_config.token}',
    };
    if (_sender != null) {
      await _sender(uri, headers, payload).timeout(_config.requestTimeout);
    } else {
      await _defaultPost(uri, headers, payload);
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
      // 4xx means the server read and refused it; only a server fault is retried.
      if (response.statusCode >= 500 || response.statusCode == 429) {
        throw HttpException('status ${response.statusCode}');
      }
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
}
