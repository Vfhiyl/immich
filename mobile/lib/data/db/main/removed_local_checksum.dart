import 'package:drift/drift.dart';

/// The checksums of the device's assets whose rows were removed (deleted from the device, or moved to its trash):
/// what an asset in the device's trash is, as its file cannot be read there by path to hash it again. Kept by a
/// trigger, whichever way the row goes (the device's sync, freeing up space, a deletion in Immich); read and pruned
/// as the device's trash is shown ([DeviceTrashRepository]).
///
/// Created when the database opens, outside drift's migrated schema, as [TimelineIndex] and for the same reasons.
abstract final class RemovedLocalChecksum {
  static const table = 'ext_removed_local_checksum';

  static const _create =
      '''
CREATE TABLE IF NOT EXISTS $table (
  id TEXT NOT NULL PRIMARY KEY,
  checksum TEXT NOT NULL
) WITHOUT ROWID''';

  // a new version gets a new name: the old trigger is dropped
  static const _triggerPrefix = 'ext_removed_local_checksum_';
  static const _trigger = '${_triggerPrefix}v1';
  static const _body =
      'BEFORE DELETE ON local_asset_entity WHEN OLD.checksum IS NOT NULL '
      'BEGIN INSERT OR REPLACE INTO $table (id, checksum) VALUES (OLD.id, OLD.checksum); END';

  static Future<void> ensure(DatabaseConnectionUser db) async {
    // a database of a schema before the device's assets had checksums (as the tests of the migrations open them)
    if (!await _hasChecksum(db)) {
      return;
    }
    await db.transaction(() async {
      await db.customStatement(_create);
      final existing = await db
          .customSelect("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '$_triggerPrefix%'")
          .map((row) => row.read<String>('name'))
          .get();
      if (existing.length == 1 && existing.single == _trigger) {
        return;
      }
      for (final name in existing) {
        await db.customStatement('DROP TRIGGER IF EXISTS "$name"');
      }
      await db.customStatement('CREATE TRIGGER "$_trigger" $_body');
    });
  }

  static Future<bool> _hasChecksum(DatabaseConnectionUser db) async {
    final columns = await db.customSelect("SELECT name FROM pragma_table_info('local_asset_entity')").get();
    return columns.any((column) => column.read<String>('name') == 'checksum');
  }
}
