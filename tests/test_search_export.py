"""Tests for combined filtering, stable paging, CSV export and post-edit consistency.

All data is generated in-process (PIL images + direct row tweaks) so the suite
is deterministic and touches no external files. Run with::

    python -m pytest -q
"""
from __future__ import annotations

import csv
import io

import pytest

# tests/conftest.py already points KEEPSTACK_DATA_DIR at a temp dir and has
# disabled AI/OCR before this module (or keepstack) is imported.
from fastapi.testclient import TestClient
from PIL import Image

from keepstack import ingest
from keepstack.app import app
from keepstack.audit import now_iso
from keepstack.db import get_conn, init_db

CSV_HEADER = ["uuid", "title", "description", "filename", "media_type", "tags", "created_at"]


def _img(color, size=(24, 24)):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG")
    return buf.getvalue()


@pytest.fixture(scope="module")
def client():
    init_db()
    with TestClient(app) as c:
        r = c.post("/api/auth/login", json={"username": "admin", "password": "admin"})
        assert r.status_code == 200, r.text
        c.headers.update({"Authorization": "Bearer " + r.json()["token"]})
        yield c


def _new_collection(client, name):
    r = client.post("/api/collections", json={"name": name})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def _make_asset(client, *, title="Asset", description="", tags=(), created_at=None,
                filename="asset.jpg", color=(10, 20, 30), collection_id=None):
    """Create an asset through the real ingest path, then pin its timestamps.

    A unique colour guarantees a distinct sha256 so content-addressed dedup does
    not collapse fixtures into one row.
    """
    color = (color[0], color[1], color[2])
    a = ingest.ingest_stream(io.BytesIO(_img(color)), filename, title=title, run_ai=False)
    conn = get_conn()
    ts = created_at or now_iso()
    conn.execute(
        "UPDATE assets SET created_at = ?, updated_at = ?, description = ? WHERE id = ?",
        (ts, ts, description, a["id"]),
    )
    conn.commit()
    for t in tags:
        r = client.post(f"/api/assets/{a['uuid']}/tags", json={"name": t})
        assert r.status_code == 200, r.text
    if collection_id:
        r = client.post(f"/api/collections/{collection_id}/assets", json={"uuids": [a["uuid"]]})
        assert r.status_code == 200, r.text
    ingest.reindex_fts(a["id"])
    return a["uuid"]


def _list(client, **params):
    r = client.get("/api/assets", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _export(client, **params):
    r = client.get("/api/assets/export.csv", params=params)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("text/csv")
    text = r.content.decode("utf-8-sig")
    return r, list(csv.reader(io.StringIO(text)))


# ---------------------------------------------------------------------------
# Combined filtering
# ---------------------------------------------------------------------------

@pytest.fixture(scope="module")
def harbor_scene(client):
    """Reproduce the README scenario with a known, exact match set."""
    cid = _new_collection(client, "Harbor Campaign")
    other_cid = _new_collection(client, "Other")
    colors = iter(range(1, 60))

    def col():
        n = next(colors) * 4
        return (n % 250, (n * 3) % 250, (n * 7) % 250)

    ground = [
        # title, description, tags, in_collection, created_at
        ("Harbor Plan A", "approved harbor plan", ["approved", "campaign"], True, "2026-01-01T00:00:01+00:00"),
        ("Harbor Plan B", "another harbor plan", ["approved", "campaign", "extra"], True, "2026-01-01T00:00:02+00:00"),
        ("Harbor Internal", "harbor internal", ["approved", "campaign", "internal"], True, "2026-01-01T00:00:03+00:00"),
        ("Harbor Single", "only approved", ["approved"], True, "2026-01-01T00:00:04+00:00"),
        ("Harbor Elsewhere", "harbor but no campaign", ["approved"], False, "2026-01-01T00:00:05+00:00"),
        ("Unrelated", "nothing relevant here", ["approved", "campaign"], True, "2026-01-01T00:00:06+00:00"),
        ("Harbor Deleted", "deleted should hide", ["approved", "campaign"], True, "2026-01-01T00:00:07+00:00"),
    ]
    uuids = []
    for title, desc, tags, in_col, ts in ground:
        u = _make_asset(client, title=title, description=desc, tags=tags,
                        created_at=ts, filename=title.lower().replace(" ", "_") + ".jpg",
                        color=col(), collection_id=cid if in_col else other_cid)
        uuids.append((u, title, tags, in_col, ts))
    deleted_uuid = next(u for u, t, *_ in uuids if t == "Harbor Deleted")
    r = client.delete(f"/api/assets/{deleted_uuid}")
    assert r.status_code == 200
    return {"cid": cid, "uuids": [u for u, *_ in uuids], "deleted": deleted_uuid}


def test_combined_filter_scene(client, harbor_scene):
    data = _list(client, q="harbor", collection_id=harbor_scene["cid"],
                 include_tags="approved,campaign", exclude_tags="internal",
                 sort="oldest", page=1, page_size=50)
    titles = [i["title"] for i in data["items"]]
    assert titles == ["Harbor Plan A", "Harbor Plan B"]
    assert data["total"] == 2
    assert harbor_scene["deleted"] not in [i["uuid"] for i in data["items"]]


def test_filters_intersect_incrementally(client, harbor_scene):
    base = dict(collection_id=harbor_scene["cid"], page_size=50)
    assert _list(client, q="harbor", **base)["total"] == 4           # A,B,internal,Single
    assert _list(client, q="harbor", include_tags="approved", **base)["total"] == 4
    assert _list(client, q="harbor", include_tags="approved,campaign", **base)["total"] == 3
    assert _list(client, q="harbor", include_tags="approved,campaign",
                 exclude_tags="internal", **base)["total"] == 2
    # no q -> keyword constraint lifted
    assert _list(client, include_tags="approved,campaign", exclude_tags="internal",
                 collection_id=harbor_scene["cid"], page_size=50)["total"] == 3


def test_blank_and_symbol_only_keywords(client):
    assert _list(client, q="   ", page_size=5)["total"] == _list(client, page_size=5)["total"]
    r = client.get("/api/assets", params={"q": "!!! ???", "page_size": 5})
    assert r.status_code == 200
    assert r.json()["total"] == _list(client, page_size=5)["total"]


def test_duplicate_tags_and_conflict(client, harbor_scene):
    dup = _list(client, q="harbor", collection_id=harbor_scene["cid"],
                include_tags=["approved", "approved", "Campaign"],
                exclude_tags=["internal", "internal"], page_size=50)
    assert dup["total"] == 2
    conflict = _list(client, q="harbor", include_tags=["approved"], exclude_tags=["APPROVED"],
                     page_size=50)
    assert conflict["total"] == 0 and conflict["items"] == []
    r, rows = _export(client, include_tags=["approved"], exclude_tags=["approved"])
    assert rows == [CSV_HEADER]


def test_media_type_filter_applies_to_list_and_export(client):
    image_total = _list(client, media_type="image", page_size=1)["total"]
    assert image_total > 0
    assert _list(client, media_type="application/x-nonexistent")["total"] == 0
    _, rows = _export(client, media_type="image")
    assert len(rows) - 1 == image_total


# ---------------------------------------------------------------------------
# Sorting + paging
# ---------------------------------------------------------------------------

@pytest.fixture(scope="module")
def tie_scene(client):
    """12 assets that all share one created_at, so ordering rests on id."""
    cid = _new_collection(client, "Tie Scene")
    ts = "2026-02-02T02:02:02+00:00"
    uuids = []
    for n in range(12):
        u = _make_asset(client, title=f"Tie Asset {n:02d}", description="tie harbor",
                        tags=["tie"], created_at=ts, color=(n * 9 % 250, n * 5 % 250, 120),
                        filename=f"tie_{n}.jpg", collection_id=cid)
        uuids.append(u)
    return {"cid": cid, "uuids": uuids}


def test_paging_covers_ties_without_duplicates_or_gaps(client, tie_scene):
    seen = []
    page = 1
    while True:
        data = _list(client, q="", collection_id=tie_scene["cid"], sort="oldest",
                     page=page, page_size=5)
        if not data["items"]:
            break
        assert data["total"] == 12 and data["total_pages"] == 3
        seen.extend(i["uuid"] for i in data["items"])
        page += 1
        assert page <= 10
    assert len(seen) == len(set(seen)) == 12
    assert set(seen) == set(tie_scene["uuids"])


def test_keyword_search_honours_sort(client, tie_scene):
    oldest = _list(client, q="harbor", collection_id=tie_scene["cid"], sort="oldest",
                   page_size=50)["items"]
    newest = _list(client, q="harbor", collection_id=tie_scene["cid"], sort="newest",
                   page_size=50)["items"]
    ids_old = [i["id"] for i in oldest]
    ids_new = [i["id"] for i in newest]
    assert ids_old == sorted(ids_old) == list(reversed(ids_new))

    # With two distinct timestamps the keyword query follows the chosen order.
    a = _make_asset(client, title="Sortable harbor old", description="harbor sorttest",
                    created_at="2025-05-05T00:00:00+00:00", color=(250, 1, 1))
    b = _make_asset(client, title="Sortable harbor new", description="harbor sorttest",
                    created_at="2026-05-05T00:00:00+00:00", color=(250, 2, 2))
    got_old = [i["uuid"] for i in _list(client, q="sorttest", sort="oldest")["items"]]
    got_new = [i["uuid"] for i in _list(client, q="sorttest", sort="newest")["items"]]
    assert got_old == [a, b]
    assert got_new == [b, a]


def test_paging_edge_cases_and_validation(client):
    data = _list(client, page=9999, page_size=5)
    assert data["items"] == [] and data["total"] >= 0
    r = client.get("/api/assets", params={"page": 0})
    assert r.status_code == 422
    r = client.get("/api/assets", params={"page": "abc"})
    assert r.status_code == 422
    r = client.get("/api/assets", params={"page_size": 0})
    assert r.status_code == 422
    r = client.get("/api/assets", params={"page_size": 1000})
    assert r.status_code == 422
    # legacy offset still works
    legacy = client.get("/api/assets", params={"limit": 3, "offset": 3}).json()
    modern = client.get("/api/assets", params={"page": 2, "page_size": 3}).json()
    assert [i["uuid"] for i in legacy["items"]] == [i["uuid"] for i in modern["items"]]


# ---------------------------------------------------------------------------
# CSV export
# ---------------------------------------------------------------------------

def test_export_matches_full_list_and_order(client, harbor_scene):
    params = dict(q="harbor", collection_id=harbor_scene["cid"],
                  include_tags="approved,campaign", exclude_tags="internal", sort="oldest")
    listing = _list(client, **params, page=1, page_size=1)
    assert listing["total"] == 2
    r, rows = _export(client, **params)
    assert rows[0] == CSV_HEADER
    assert len(rows) - 1 == 2                     # all matches, not just the 1-row page
    assert r.headers["x-total-count"] == "2"
    assert rows[1][1] == "Harbor Plan A"
    assert rows[2][1] == "Harbor Plan B"
    assert "attachment" in r.headers["content-disposition"]

    # page_size=1 descending list page1/page2 == export order flipped
    p1 = _list(client, **{**params, "sort": "newest"}, page=1, page_size=1)["items"]
    p2 = _list(client, **{**params, "sort": "newest"}, page=2, page_size=1)["items"]
    _, rows_desc = _export(client, **{**params, "sort": "newest"})
    assert [x[0] for x in rows_desc[1:]] == [p1[0]["uuid"], p2[0]["uuid"]]


def test_export_requires_auth(client):
    r = client.get("/api/assets/export.csv", headers={"Authorization": ""})
    assert r.status_code == 401
    r = client.get("/api/assets/export.csv", headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401


def test_export_zero_results_has_header_only(client):
    _, rows = _export(client, q="zzzz_no_such_keyword_zzzz")
    assert rows == [CSV_HEADER]


def test_export_escapes_commas_quotes_newlines_and_chinese(client):
    tricky = 'Harbor, "quoted" line\nsecond 行'
    tags = ["campaign", "中文标签"]
    u = _make_asset(client, title="导出测试, \"标题\"", description=tricky, tags=tags,
                    created_at="2026-03-03T03:03:03+00:00", color=(7, 77, 177),
                    filename="导出,file.jpg")
    _, rows = _export(client, q="harbor_export_needle")
    assert rows[0] == CSV_HEADER
    # add a keyword only this asset has, then export through that filter
    conn = get_conn()
    aid = conn.execute("SELECT id FROM assets WHERE uuid = ?", (u,)).fetchone()["id"]
    conn.execute("UPDATE assets SET description = ? WHERE id = ?",
                 (tricky + " harbor_export_needle", aid))
    conn.commit()
    ingest.reindex_fts(aid)
    r, rows = _export(client, q="harbor_export_needle")
    assert len(rows) == 2
    row = rows[1]
    assert row[1] == "导出测试, \"标题\""
    assert row[2] == tricky + " harbor_export_needle"
    assert row[3] == "导出,file.jpg"
    assert row[5] == "campaign;中文标签"
    assert row[6] == "2026-03-03T03:03:03+00:00"
    # BOM present so spreadsheet tools detect UTF-8
    assert r.content.startswith(b"\xef\xbb\xbf")


# ---------------------------------------------------------------------------
# Post-edit consistency
# ---------------------------------------------------------------------------

def test_edit_title_description_and_tags_reflected_in_query_and_export(client):
    cid = _new_collection(client, "Edit Scene")
    u = _make_asset(client, title="Edit Original", description="oldword",
                    tags=["keepme"], created_at="2026-04-04T04:04:04+00:00",
                    color=(3, 133, 203), filename="edit.jpg", collection_id=cid)

    assert _list(client, q="oldword")["total"] == 1
    assert _list(client, q="newterm")["total"] == 0

    # PATCH title + description
    r = client.patch(f"/api/assets/{u}", json={"title": "Edit Renamed", "description": "newterm 新描述"})
    assert r.status_code == 200
    assert _list(client, q="oldword")["total"] == 0
    assert _list(client, q="newterm")["total"] == 1
    assert _list(client, include_tags="keepme")["total"] == 1

    # tags: add "approved"/"campaign", drop "keepme"
    assert client.post(f"/api/assets/{u}/tags", json={"name": "approved"}).status_code == 200
    assert client.post(f"/api/assets/{u}/tags", json={"name": "campaign"}).status_code == 200
    assert client.delete(f"/api/assets/{u}/tags/keepme").status_code == 200
    assert _list(client, include_tags="approved,campaign", collection_id=cid)["total"] == 1
    assert _list(client, include_tags="keepme")["total"] == 0

    # export agrees with the list after the edits
    params = dict(q="newterm", include_tags="approved,campaign", exclude_tags="internal")
    total = _list(client, **params, page=1, page_size=5)["total"]
    _, rows = _export(client, **params)
    assert total == 1 and len(rows) == 2
    assert rows[1][1] == "Edit Renamed"
    assert rows[1][2] == "newterm 新描述"
    assert rows[1][5] == "approved;campaign"
