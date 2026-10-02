"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";

type Suggestion = { id: string; type: "order" | "item" | "factory"; title: string; description: string; href: string };
const TYPE_LABEL: Record<Suggestion["type"], string> = { order: "발주", item: "품목", factory: "공장" };

export function SearchBox() {
  const router = useRouter();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Suggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [active, setActive] = useState(-1);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    const term = query.trim();
    if (term.length < 2) {
      setResults([]);
      setLoading(false);
      setError(false);
      setActive(-1);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(term)}`, { signal: controller.signal });
        const data = await response.json() as { results?: Suggestion[] };
        if (!response.ok) throw new Error("search unavailable");
        setResults(Array.isArray(data.results) ? data.results : []);
        setActive(-1);
      } catch {
        if (!controller.signal.aborted) {
          setResults([]);
          setError(true);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const choose = (result: Suggestion) => {
    setFocused(false);
    setQuery("");
    router.push(result.href);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      setFocused(false);
      setActive(-1);
    } else if (event.key === "ArrowDown" && results.length) {
      event.preventDefault();
      setFocused(true);
      setActive(index => (index + 1) % results.length);
    } else if (event.key === "ArrowUp" && results.length) {
      event.preventDefault();
      setFocused(true);
      setActive(index => (index <= 0 ? results.length - 1 : index - 1));
    } else if (event.key === "Enter" && active >= 0 && results[active]) {
      event.preventDefault();
      choose(results[active]);
    }
  };

  const showList = focused && query.trim().length >= 2;
  const status = query.trim().length < 2
    ? "2글자 이상 입력하면 검색합니다"
    : loading ? "검색 중입니다" : error ? "검색 서비스에 연결할 수 없습니다" : results.length ? `${results.length}개 검색 결과` : "검색 결과가 없습니다";

  return (
    <div className="workspace-search" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
    }}>
      <label className="sr-only" htmlFor={`${listId}-input`}>품목·공장·발주 검색</label>
      <span className="workspace-search-icon" aria-hidden="true">⌕</span>
      <input
        id={`${listId}-input`}
        type="search"
        role="combobox"
        aria-label="품목·공장·발주 검색"
        aria-describedby={`${listId}-hint`}
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={showList ? listId : undefined}
        aria-activedescendant={showList && active >= 0 ? `${listId}-option-${active}` : undefined}
        placeholder="품목·공장·발주 검색"
        value={query}
        onChange={event => setQuery(event.target.value)}
        onFocus={() => setFocused(true)}
        onKeyDown={onKeyDown}
      />
      <span id={`${listId}-hint`} className="sr-only">2글자 이상 입력하면 검색합니다</span>
      {showList && <div className="search-suggestions">
        <div id={listId} role="listbox" aria-label="검색 자동완성">
          {!loading && results.map((result, index) => <button
            id={`${listId}-option-${index}`}
            className={`search-option ${active === index ? "is-active" : ""}`}
            type="button"
            role="option"
            aria-selected={active === index}
            key={result.id}
            onMouseDown={event => event.preventDefault()}
            onClick={() => choose(result)}
          >
            <span className="search-option-main"><b>{result.title}</b><small>{TYPE_LABEL[result.type]}</small></span>
            <span className="search-option-detail">{result.description}</span>
          </button>)}
        </div>
        {loading && <p className="search-status">검색 중…</p>}
        {!loading && !error && results.length === 0 && <p className="search-status">검색 결과가 없습니다</p>}
        {error && <p className="search-status">검색 서비스를 사용할 수 없습니다</p>}
        <span className="sr-only" role="status">{status}</span>
      </div>}
    </div>
  );
}
