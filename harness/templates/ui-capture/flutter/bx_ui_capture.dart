// Portable 1-line Flutter Widget Test UI state capture helper (normal + abnormal states).
// Zero overhead during normal `flutter test`: only captures PNG + metadata when run with
// `--dart-define=BAYNEX_CAPTURE_UI=true`.
// Copy or import into your Flutter repo's `test/support/bx_ui_capture.dart`.

import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

enum BxUiStateKind {
  normal,
  empty,
  error,
  loading,
  permission,
  offline,
  edgeCase,
}

extension BxUiStateKindWire on BxUiStateKind {
  String get wireValue => switch (this) {
    BxUiStateKind.normal => 'normal',
    BxUiStateKind.empty => 'empty',
    BxUiStateKind.error => 'error',
    BxUiStateKind.loading => 'loading',
    BxUiStateKind.permission => 'permission',
    BxUiStateKind.offline => 'offline',
    BxUiStateKind.edgeCase => 'edge_case',
  };
}

const bool _kCaptureEnabled = bool.fromEnvironment('BAYNEX_CAPTURE_UI');
const String _kCaptureOutDir = String.fromEnvironment(
  'BAYNEX_CAPTURE_UI_DIR',
  defaultValue: '.harness-stash/ui-captures',
);

/// Captures the rendered widget tree as a crisp 2x PNG + sidecar JSON metadata
/// for `baynex-ui-sync.mjs` SHA-256 preflight & upload.
///
/// No-op (0ms) unless `--dart-define=BAYNEX_CAPTURE_UI=true` is passed.
Future<void> captureBaynexUiState(
  WidgetTester tester, {
  required String featureKey,
  required String screenKey,
  required String screenName,
  String surface = 'default',
  String stateKey = 'normal',
  BxUiStateKind stateKind = BxUiStateKind.normal,
  String stateLabel = '通常',
  double pixelRatio = 2.0,
  String? outDir,
}) async {
  if (!_kCaptureEnabled) return;

  await tester.pump();
  final boundaryFinder = find.byType(RepaintBoundary);
  if (boundaryFinder.evaluate().isEmpty) return;
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    boundaryFinder.first,
  );

  final targetDir = outDir ?? _kCaptureOutDir;
  final safeScreen = screenKey.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
  final safeState = stateKey.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
  final stem = safeState == 'normal' ? safeScreen : '${safeScreen}--$safeState';

  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: pixelRatio);
    try {
      final byteData = await image.toByteData(format: ui.ImageByteFormat.png);
      if (byteData == null) return;
      final dir = Directory(targetDir);
      await dir.create(recursive: true);
      final pngFile = File('${dir.path}/$stem.png');
      await pngFile.writeAsBytes(byteData.buffer.asUint8List());
      final metaFile = File('${dir.path}/$stem.meta.json');
      await metaFile.writeAsString(
        const JsonEncoder.withIndent('  ').convert(<String, Object?>{
          'featureKey': featureKey,
          'appSurface': surface,
          'screenKey': stem,
          'variantGroup': screenKey,
          'screenName': screenName,
          'stateKey': stateKey,
          'stateKind': stateKind.wireValue,
          'stateLabel': stateLabel,
          'file': '$stem.png',
          'capturedAt': DateTime.now().toUtc().toIso8601String(),
        }),
      );
    } finally {
      image.dispose();
    }
  });
}
