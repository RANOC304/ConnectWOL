# Coverage report: ConnectWOL

Date: 2026-12-10. Inventory sources: merge:candidates.json, routes, ui-pages.

| Measure | Count |
| --- | --- |
| Capabilities found | 32 |
| In scope (not excluded) | 29 |
| Built | 29 (100.0%) |
| Verified | 29 (100.0%) |
| Verified through the generic tool only | 0 |
| Excluded | 3 |
| Blocked | 0 |

## By area

| Area | Capabilities | Verified | Built, not verified | Not built | Excluded | Blocked |
| --- | --- | --- | --- | --- | --- | --- |
| app | 3 | 3 | 0 | 0 | 0 | 0 |
| devices | 13 | 13 | 0 | 0 | 0 | 0 |
| wake | 3 | 3 | 0 | 0 | 0 | 0 |
| status | 1 | 1 | 0 | 0 | 0 | 0 |
| history | 2 | 2 | 0 | 0 | 0 | 0 |
| settings | 3 | 3 | 0 | 0 | 0 | 0 |
| guide | 3 | 3 | 0 | 0 | 0 | 0 |
| about | 1 | 1 | 0 | 0 | 0 | 0 |
| ui | 3 | 0 | 0 | 0 | 3 | 0 |

## Excluded on purpose

| Capability | Reason |
| --- | --- |
| ui.theme | Stored per browser (localStorage): no effect outside the person's own browser |
| ui.install_pwa | Done by a person in the phone browser |
| ui.guide_progress | Stored per browser (localStorage) |

## Every capability

| Capability | Surface | Risk | Status | Tool | Evidence |
| --- | --- | --- | --- | --- | --- |
| app.status | source | read | verified | connectwol_app_status | smoke 2026-12-10: connectwol_app_status ok in 513 ms; connectwol_app_status ok in 454 ms |
| app.start | cli | write | verified | connectwol_app_start | smoke 2026-12-10: connectwol_app_start ok in 472 ms |
| app.stop | cli | write | verified | connectwol_app_stop | smoke 2026-12-10: connectwol_app_stop ok in 626 ms |
| devices.list | api | read | verified | connectwol_devices_list | smoke 2026-12-10: connectwol_devices_list ok in 11 ms |
| devices.get | api | read | verified | connectwol_devices_get | smoke 2026-12-10: connectwol_devices_get ok in 13 ms |
| devices.search | source | read | verified | connectwol_devices_list | smoke 2026-12-10: connectwol_devices_list ok in 6 ms |
| devices.filter_group | source | read | verified | connectwol_devices_list | smoke 2026-12-10: connectwol_devices_list ok in 13 ms |
| devices.list_groups | source | read | verified | connectwol_devices_list | smoke 2026-12-10: connectwol_devices_list ok in 13 ms |
| devices.create | api | write | verified | connectwol_devices_add | smoke 2026-12-10: connectwol_devices_add ok in 17 ms; connectwol_devices_add ok in 20 ms |
| devices.update | api | write | verified | connectwol_devices_update | smoke 2026-12-10: connectwol_devices_update ok in 26 ms |
| devices.delete | api | destructive | verified | connectwol_devices_delete | smoke 2026-12-10: connectwol_devices_delete ok in 59 ms |
| devices.duplicate | api | write | verified | connectwol_devices_duplicate | smoke 2026-12-10: connectwol_devices_duplicate ok in 17 ms |
| devices.reorder | api | write | verified | connectwol_devices_reorder | smoke 2026-12-10: connectwol_devices_reorder ok in 33 ms |
| devices.export | api | read | verified | connectwol_devices_export | smoke 2026-12-10: connectwol_devices_export ok in 21 ms; connectwol_devices_export ok in 20 ms |
| devices.import_append | api | write | verified | connectwol_devices_import | smoke 2026-12-10: connectwol_devices_import ok in 11 ms |
| devices.import_replace | api | destructive | verified | connectwol_devices_replace_all | smoke 2026-12-10: connectwol_devices_replace_all ok in 29 ms |
| wake.device | api | write | verified | connectwol_devices_wake | smoke 2026-12-10: connectwol_devices_wake ok in 291 ms |
| wake.selection | api | write | verified | connectwol_devices_wake | smoke 2026-12-10: connectwol_devices_wake ok in 309 ms |
| wake.group | api | write | verified | connectwol_devices_wake | smoke 2026-12-10: connectwol_devices_wake ok in 270 ms |
| status.check | api | read | verified | connectwol_devices_check_online | smoke 2026-12-10: connectwol_devices_check_online ok in 24 ms; connectwol_devices_check_online ok in 33 ms |
| history.list | api | read | verified | connectwol_history_list | smoke 2026-12-10: connectwol_history_list ok in 8 ms; connectwol_history_list ok in 17 ms |
| history.clear | api | destructive | verified | connectwol_history_clear | smoke 2026-12-10: connectwol_history_clear ok in 29 ms |
| settings.get | api | read | verified | connectwol_settings_get | smoke 2026-12-10: connectwol_settings_get ok in 20 ms; connectwol_settings_get ok in 8 ms |
| settings.default_port | api | write | verified | connectwol_settings_update | smoke 2026-12-10: connectwol_settings_update ok in 8 ms |
| settings.repeat_count | api | write | verified | connectwol_settings_update | smoke 2026-12-10: connectwol_settings_update ok in 6 ms |
| guide.index | ui | read | verified | connectwol_guide_read | smoke 2026-12-10: connectwol_guide_read ok in 7 ms |
| guide.step | ui | read | verified | connectwol_guide_read | smoke 2026-12-10: connectwol_guide_read ok in 22 ms |
| guide.troubleshooting | ui | read | verified | connectwol_guide_read | smoke 2026-12-10: connectwol_guide_read ok in 11 ms |
| about.read | ui | read | verified | connectwol_guide_read | smoke 2026-12-10: connectwol_guide_read ok in 17 ms |
| ui.theme | ui | write | excluded | - |  |
| ui.install_pwa | ui | write | excluded | - |  |
| ui.guide_progress | ui | write | excluded | - |  |

