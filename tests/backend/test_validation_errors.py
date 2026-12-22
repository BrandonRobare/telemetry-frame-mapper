from __future__ import annotations

import pytest


@pytest.mark.parametrize("value", ["NaN", "Infinity", "-Infinity"])
@pytest.mark.parametrize(
    ("method", "path", "field"),
    [
        ("POST", "/plans/generate", "side_overlap_pct"),
        ("PATCH", "/settings", "altitude_ft"),
    ],
)
def test_non_finite_json_is_a_422_not_a_500(client, method, path, field, value):
    body = f'{{"{field}": {value}}}'
    if path == "/settings":
        body = f'{{"mission": {body}}}'
    response = client.request(
        method, path, content=body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422, response.text
    assert any(field in error["loc"] for error in response.json()["detail"])
