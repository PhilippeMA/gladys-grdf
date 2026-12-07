# Changelog

All notable changes to this integration are documented here. The Release
workflow moves the `[Unreleased]` section under the released version.

## [Unreleased]

### Changed

- Declared for France only (`countries: ["FR"]`): the Gladys catalog of an
  instance located elsewhere no longer lists it in its browse views (the
  search still finds it). Requires Gladys 5.3.0 or later.

## [1.3.2] - 2026-12-06

### Fixed

- The outside temperature never reached Gladys for meters whose readings carry
  none (GRDF often leaves the field empty and serves it from a separate weather
  series). The integration asked that series for "one day ending today": GRDF
  has no temperature for today yet, wants at least ten days, and the new
  reading of a daily pass is two days old, so the answer never covered it. The
  window now ends on the newest reading (yesterday at the latest), spans at
  least ten days, and is split beyond 730. A failure of that series is now a
  warning instead of a hidden debug line, and each pass logs how many days got
  their temperature.
- Days imported before this version are not back-filled: remove the meter and
  add it again from the Discovery tab to re-import the history with its
  temperatures.

## [1.3.1] - 2026-12-06

### Fixed

- The conversion factor showed in Gladys as a blank grey square with no type:
  its `unknown`/`decimal` pair passes the API, but the Gladys interface has no
  icon or label for it. It is now `unknown`/`unknown`, which Gladys displays.
  Existing meters: update the device from the Discovery tab.

## [1.3.0] - 2026-12-06

### Added

- Two sensors from fields GRDF already returned: **Coefficient de conversion
  (kWh/m³)**, the factor GRDF applied to turn the volume into energy, and
  **Relevé estimé**, a binary that is on when GRDF estimated the reading
  instead of measuring it. Both keep their history. They are published when
  their value changes and on the newest day only, so a long history import
  costs barely more than before. Existing meters get them by updating the
  device from the Discovery tab; the days already imported are not back-filled
  unless the meter is removed and added again.

## [1.2.1] - 2026-10-22

### Fixed

- A GRDF that cannot be reached is now reported as such — "GRDF refused the
  connection (ECONNREFUSED)", "did not accept the connection in time", "could
  not be resolved (DNS)" — instead of a bare `TypeError: fetch failed`, and
  retried within the pass. A connection problem is not a refused login, and the
  message now says so rather than sending the user to check their password.

## [1.2.0] - 2026-10-20

### Added

- Energy cost tracking. The daily consumption is now published through the
  Gladys dated-consumption API instead of the states path: Gladys derives a
  cost feature from it, attaches it to the meter and prices it against the
  energy contract the user configures. Requires **Gladys 5.2.0 or later**.

### Changed

- The meter index is now a volume sensor (m³) instead of an energy index.
  Gladys treats an energy index as a cumulative **energy** reading: it derived
  a half-hourly consumption and a cost from the deltas of our cubic metres and
  hung them under the main electric meter, billing gas volume at the
  electricity price.
- The daily consumption is now stamped by Gladys at the local midnight of the
  gas day, instead of noon UTC by the integration: the core owns the instant of
  an interval. Days already imported keep their old timestamp; no day ends up
  with two values, since the cursor never goes back on its own.
- SDK 0.12 → 0.15, Node 22 minimum, refreshed CI and release workflows from
  the official template.

### Upgrading

Gladys does not update the features of a device that is already created — a
re-publication of the discovery list only refreshes its params. A meter added
before this version therefore keeps its index declared as an energy index, and
its consumption on the states path: it keeps working, but gains no cost sensor,
and on Gladys 5.2 its cubic metres may show up as a consumption under the main
electric meter. Deleting the device and adding it back from the Discovery tab
gives the new definition — at the price of its history, which is re-imported
over the window configured in **History to import**.

### Fixed

- `/data` is now created owned by the `node` user in the image. Docker gives a
  new volume the owner of the image's directory, so `/data` was root-owned and
  the integration could not write its synchronization cursor: it fell back to
  memory and re-imported the history window on every restart.

[Unreleased]: https://github.com/PhilippeMA/gladys-grdf/compare/v1.3.2...HEAD
[1.3.2]: https://github.com/PhilippeMA/gladys-grdf/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/PhilippeMA/gladys-grdf/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/PhilippeMA/gladys-grdf/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/PhilippeMA/gladys-grdf/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/PhilippeMA/gladys-grdf/releases/tag/v1.2.0
