from arb.store.postgres import _migration_files, unapplied


def test_unapplied_keeps_file_order_and_skips_applied() -> None:
    names = ["0001_init.sql", "0002_control.sql", "0003_open_params.sql"]

    assert unapplied(names, {"0002_control.sql"}) == ["0001_init.sql", "0003_open_params.sql"]


def test_nothing_is_pending_once_every_file_is_applied() -> None:
    names = [f.name for f in _migration_files()]

    assert names
    assert unapplied(names, set(names)) == []


def test_migration_files_are_in_name_order() -> None:
    names = [f.name for f in _migration_files()]

    assert names == sorted(names)
