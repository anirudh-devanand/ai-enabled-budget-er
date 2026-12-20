from app.core.config import Settings


def test_production_allowlist_has_no_implicit_local_or_retired_origins():
    settings = Settings(_env_file=None, env="production", cors_origins="https://web.example/, https://web.example")
    assert settings.cors_origin_list() == ["https://web.example"]


def test_development_supports_both_loopback_names_and_custom_test_origins():
    settings = Settings(_env_file=None, env="development", cors_origins="http://127.0.0.1:3197")
    assert settings.cors_origin_list() == [
        "http://127.0.0.1:3197", "http://localhost:3000", "http://127.0.0.1:3000"
    ]
