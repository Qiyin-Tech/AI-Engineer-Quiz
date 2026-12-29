"""Search and discovery.

Three complementary modes over one catalog:

  * keyword  - FTS5 full-text across title, description, tags, metadata
  * filter   - faceted structured filters (media type, tag, status, dates)
  * semantic - embedding cosine ranking ("natural language" / more-like-this)

Facet counts are returned alongside results so the UI can render a live,
drill-down sidebar.

Listing, counting and CSV export all share one query builder
(``_build_asset_query``) so the three can never drift apart. All filter
conditions are intersected and only ``active`` assets are returned. The
ordering always appends a unique tie-break column (``a.id``) so pages never
repeat or skip rows when ``created_at`` values collide.
"""
from __future__ import annotations

import math
from typing import Iterable, Optional

from . import ai
from .db import get_conn

# Order clauses for every supported sort. The trailing a.id is the stability
# guarantee: it is unique, so (created_at, id) is a total order and LIMIT /
# OFFSET paging over equal timestamps can neither duplicate nor drop a row.
SORTS = {
    "newest": "a.created_at DESC, a.id DESC",
    "oldest": "a.created_at ASC, a.id ASC",
    "name": "a.title ASC, a.id ASC",
    "largest": "a.size DESC, a.id DESC",
}
DEFAULT_SORT = "newest"

EXPORT_COLUMNS = ["uuid", "title", "description", "filename", "media_type", "tags", "created_at"]


def _fts_query(q: str) -> str:
    """Turn user text into a safe FTS5 prefix query.

    Non-alphanumeric characters are treated as separators and each term is
    quoted as a prefix match ("term"*), which also neutralises FTS5 operators
    such as AND/OR/NOT/NEAR or a stray leading '-'. Whitespace-only or
    punctuation-only input yields "" so callers can treat it as "no keyword
    constraint" instead of running MATCH with an empty expression.
    """
    terms = [t for t in "".join(c if c.isalnum() or c.isspace() else " " for c in q).split() if t]
    return " ".join(f'"{t}"*' for t in terms)


def _clean_tags(tags: Optional[Iterable[str]]) -> list[str]:
    """Normalise tag names: trim, casefold to match stored names, drop blanks,
    de-duplicate while keeping insertion order."""
    out: list[str] = []
    seen: set[str] = set()
    for raw in tags or []:
        name = (raw or "").strip().lower()
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def _build_asset_query(
    *,
    q: str = "",
    media_type: Optional[str] = None,
    include_tags: Optional[Iterable[str]] = None,
    exclude_tags: Optional[Iterable[str]] = None,
    collection_id: Optional[int] = None,
    status: str = "active",
) -> tuple[Optional[str], list, Optional[str]]:
    """Build the shared WHERE clause, its parameters, and an ORDER BY clause.

    Returns ``(where_sql, params, order_sql)``; ``order_sql`` is None here and
    supplied by the caller. A ``None`` where_sql means the filter set is
    unsatisfiable by definition (the same tag is both required and excluded),
    and callers must short-circuit to an empty result.
    """
    includes = _clean_tags(include_tags)
    excludes = _clean_tags(exclude_tags)
    if set(includes) & set(excludes):
        # A tag can never be both required and forbidden -> empty result.
        return None, [], None

    where = ["a.status = ?"]
    params: list = [status]

    fts = _fts_query(q) if q and q.strip() else ""
    if fts:
        # Skip the FTS join when the user typed only punctuation/whitespace.
        where.append("a.id IN (SELECT rowid FROM asset_fts WHERE asset_fts MATCH ?)")
        params.append(fts)

    if media_type:
        where.append("a.media_type = ?")
        params.append(media_type)

    if collection_id is not None:
        where.append(
            "EXISTS (SELECT 1 FROM collection_assets ca "
            "WHERE ca.asset_id = a.id AND ca.collection_id = ?)"
        )
        params.append(collection_id)

    if includes:
        # Must contain ALL include tags. COUNT(DISTINCT t.name) makes the
        # condition idempotent under duplicate tag names.
        placeholders = ",".join("?" for _ in includes)
        where.append(
            "a.id IN (SELECT at.asset_id FROM asset_tags at "
            "JOIN tags t ON t.id = at.tag_id "
            f"WHERE t.name IN ({placeholders}) "
            "GROUP BY at.asset_id HAVING COUNT(DISTINCT t.name) = ?)"
        )
        params.extend(includes)
        params.append(len(includes))

    if excludes:
        # Exclude the asset if it carries ANY exclude tag.
        placeholders = ",".join("?" for _ in excludes)
        where.append(
            "NOT EXISTS (SELECT 1 FROM asset_tags at "
            "JOIN tags t ON t.id = at.tag_id "
            f"WHERE at.asset_id = a.id AND t.name IN ({placeholders}))"
        )
        params.extend(excludes)

    return " AND ".join(where), params, ""  # order filled by caller


def _order_sql(sort: str) -> str:
    """Resolve a sort key to a safe, total-order clause (unknown -> newest)."""
    return SORTS.get(sort or "", SORTS[DEFAULT_SORT])


def normalize_paging(*, page: Optional[int], page_size: Optional[int],
                     limit: Optional[int], offset: Optional[int]) -> tuple[int, int, int]:
    """Return ``(page, page_size, offset)`` for the list endpoint.

    ``page`` / ``page_size`` are the canonical paging API. Legacy callers that
    still send ``limit`` / ``offset`` keep working: when ``page`` is not given,
    the offset is converted into the page containing it. Values are clamped so
    a bad query can never reach SQL as a negative LIMIT/OFFSET.
    """
    size = page_size if page_size is not None else (limit if limit is not None else 24)
    size = max(1, min(int(size), 200))
    if page is None:
        off = max(0, int(offset or 0))
        page = off // size + 1
        off = off if offset is not None else (page - 1) * size
    else:
        page = max(1, int(page))
        off = (page - 1) * size
    return page, size, off


def search(
    *,
    q: str = "",
    media_type: Optional[str] = None,
    tag: Optional[str] = None,
    include_tags: Optional[Iterable[str]] = None,
    exclude_tags: Optional[Iterable[str]] = None,
    collection_id: Optional[int] = None,
    status: str = "active",
    sort: str = DEFAULT_SORT,
    mode: str = "keyword",
    page: Optional[int] = None,
    page_size: Optional[int] = None,
    limit: Optional[int] = 60,
    offset: Optional[int] = 0,
) -> dict:
    # ``tag`` stays as a single-value compatibility alias for older clients.
    includes = list(include_tags or [])
    if tag:
        includes.append(tag)

    if mode == "semantic" and q.strip():
        pg, sz, off = normalize_paging(page=page, page_size=page_size, limit=limit, offset=offset)
        out = _semantic_search(q, media_type, status, sz, off)
        out["page"], out["page_size"] = pg, sz
        out["total_pages"] = math.ceil(out["total"] / sz) if out["total"] else 0
        return out

    pg, sz, off = normalize_paging(page=page, page_size=page_size, limit=limit, offset=offset)
    conn = get_conn()
    where_sql, params, _ = _build_asset_query(
        q=q, media_type=media_type, include_tags=includes,
        exclude_tags=exclude_tags, collection_id=collection_id, status=status,
    )
    order = _order_sql(sort)

    if where_sql is None:  # include/exclude conflict -> empty result set
        return {
            "total": 0, "page": pg, "page_size": sz, "total_pages": 0,
            "items": [], "facets": _facets(status), "mode": mode,
        }

    # One read transaction keeps the COUNT and the page read consistent even
    # if a writer commits in between (within a single request).
    try:
        conn.execute("BEGIN")
    except Exception:
        pass  # a transaction may already be open on this connection
    try:
        total = conn.execute(
            f"SELECT COUNT(*) AS c FROM assets a WHERE {where_sql}", params
        ).fetchone()["c"]
        rows = conn.execute(
            f"SELECT a.* FROM assets a WHERE {where_sql} ORDER BY {order} LIMIT ? OFFSET ?",
            [*params, sz, off],
        ).fetchall()
    finally:
        conn.commit()

    return {
        "total": total,
        "page": pg,
        "page_size": sz,
        "total_pages": math.ceil(total / sz) if total else 0,
        "items": [_card(dict(r)) for r in rows],
        "facets": _facets(status),
        "mode": mode,
    }


def count_matches(
    *,
    q: str = "",
    media_type: Optional[str] = None,
    include_tags: Optional[Iterable[str]] = None,
    exclude_tags: Optional[Iterable[str]] = None,
    collection_id: Optional[int] = None,
    status: str = "active",
    sort: str = DEFAULT_SORT,
) -> int:
    """Number of assets the export will contain (used for audit + header)."""
    where_sql, params, _ = _build_asset_query(
        q=q, media_type=media_type, include_tags=include_tags,
        exclude_tags=exclude_tags, collection_id=collection_id, status=status,
    )
    if where_sql is None:
        return 0
    return get_conn().execute(
        f"SELECT COUNT(*) AS c FROM assets a WHERE {where_sql}", params
    ).fetchone()["c"]


def export_rows(
    *,
    q: str = "",
    media_type: Optional[str] = None,
    include_tags: Optional[Iterable[str]] = None,
    exclude_tags: Optional[Iterable[str]] = None,
    collection_id: Optional[int] = None,
    status: str = "active",
    sort: str = DEFAULT_SORT,
) -> Iterable[dict]:
    """Yield every asset matching the filters, in the same order as the list.

    No LIMIT/OFFSET is applied: export covers all matches, not just one page.
    ``tags`` is an ordered ``;``-separated string of tag names.
    """
    where_sql, params, _ = _build_asset_query(
        q=q, media_type=media_type, include_tags=include_tags,
        exclude_tags=exclude_tags, collection_id=collection_id, status=status,
    )
    if where_sql is None:
        return
    order = _order_sql(sort)
    conn = get_conn()
    cur = conn.execute(
        f"""SELECT a.uuid, a.title, a.description, a.filename, a.media_type, a.created_at,
                   (SELECT GROUP_CONCAT(t.name, ';') FROM (
                        SELECT t2.name FROM asset_tags at2
                        JOIN tags t2 ON t2.id = at2.tag_id
                        WHERE at2.asset_id = a.id ORDER BY t2.name
                    ) t) AS tags
            FROM assets a WHERE {where_sql} ORDER BY {order}""",
        params,
    )
    for row in cur:
        yield dict(row)


def _semantic_search(q, media_type, status, limit, offset) -> dict:
    conn = get_conn()
    qvec = ai.embed(q)
    where = ["status = ?", "embedding IS NOT NULL"]
    params: list = [status]
    if media_type:
        where.append("media_type = ?")
        params.append(media_type)
    rows = conn.execute(
        f"SELECT * FROM assets WHERE {' AND '.join(where)}", params
    ).fetchall()
    scored = []
    for r in rows:
        score = ai.cosine(qvec, ai.unpack_embedding(r["embedding"]))
        scored.append((score, r))
    scored.sort(key=lambda x: (x[0], x[1]["id"]), reverse=True)
    page = scored[offset:offset + limit]
    items = []
    for score, r in page:
        card = _card(dict(r))
        card["score"] = round(score, 4)
        items.append(card)
    return {"total": len(scored), "items": items, "facets": _facets(status), "mode": "semantic"}


def more_like(asset_id: int, limit: int = 12) -> list[dict]:
    conn = get_conn()
    base = conn.execute("SELECT embedding FROM assets WHERE id = ?", (asset_id,)).fetchone()
    if not base or not base["embedding"]:
        return []
    bvec = ai.unpack_embedding(base["embedding"])
    rows = conn.execute(
        "SELECT * FROM assets WHERE id != ? AND status = 'active' AND embedding IS NOT NULL",
        (asset_id,),
    ).fetchall()
    scored = [(ai.cosine(bvec, ai.unpack_embedding(r["embedding"])), r) for r in rows]
    scored.sort(key=lambda x: (x[0], x[1]["id"]), reverse=True)
    out = []
    for score, r in scored[:limit]:
        card = _card(dict(r))
        card["score"] = round(score, 4)
        out.append(card)
    return out


def _facets(status: str) -> dict:
    conn = get_conn()
    media = conn.execute(
        "SELECT media_type, COUNT(*) c FROM assets WHERE status = ? GROUP BY media_type ORDER BY c DESC",
        (status,),
    ).fetchall()
    tags = conn.execute(
        """SELECT t.name, COUNT(*) c FROM tags t
           JOIN asset_tags at ON at.tag_id = t.id
           JOIN assets a ON a.id = at.asset_id AND a.status = ?
           GROUP BY t.name ORDER BY c DESC LIMIT 25""",
        (status,),
    ).fetchall()
    return {
        "media_types": [{"value": r["media_type"], "count": r["c"]} for r in media],
        "tags": [{"value": r["name"], "count": r["c"]} for r in tags],
    }


def _card(a: dict) -> dict:
    """Compact asset representation for grid/list views."""
    return {
        "id": a["id"],
        "uuid": a["uuid"],
        "title": a["title"],
        "filename": a["filename"],
        "media_type": a["media_type"],
        "mime_type": a["mime_type"],
        "ext": a["ext"],
        "size": a["size"],
        "width": a["width"],
        "height": a["height"],
        "alt_text": a["alt_text"],
        "status": a["status"],
        "created_at": a["created_at"],
    }
