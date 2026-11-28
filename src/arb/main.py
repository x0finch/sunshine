import os


def main() -> None:
    # Imported per environment so the validation app never loads the live trading stack.
    if os.environ.get("ARB_ENV", "").lower() == "sandbox":
        from arb.runtime.sandbox_app import run
    else:
        from arb.runtime.app import run
    run()


if __name__ == "__main__":
    main()
