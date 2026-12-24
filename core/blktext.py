# -*- coding: utf-8 -*-
"""轻量文本 BLK 解析/回写：保留字段顺序、重复键和原始类型标识。"""
from __future__ import annotations

import re

_SCALAR = re.compile(r'^"((?:[^"\\]|\\.)*)"(?::([A-Za-z0-9_]+))?\s*=\s*(.*)$')
_BLOCK = re.compile(r'^"((?:[^"\\]|\\.)*)"\s*\{\s*$')


class Item:
    __slots__ = ("key", "typ", "raw", "children")

    def __init__(self, key: str, typ: str | None = None, raw: str | None = None, children=None):
        self.key = key
        self.typ = typ
        self.raw = raw
        self.children = children

    @property
    def is_block(self) -> bool:
        return self.children is not None

    def blocks(self, key: str):
        return [c for c in self.children if c.is_block and c.key == key]

    def scalars(self, key: str):
        return [c for c in self.children if not c.is_block and c.key == key]

    def first_block(self, key: str):
        b = self.blocks(key)
        return b[0] if b else None

    def first_scalar(self, key: str):
        s = self.scalars(key)
        return s[0] if s else None

    def get(self, key: str, default=None):
        s = self.first_scalar(key)
        return s.raw if s else default

    def set(self, key: str, raw: str, typ: str | None = None):
        s = self.first_scalar(key)
        if s is not None:
            s.raw = raw
            if typ:
                s.typ = typ
            return True
        self.children.append(Item(key, typ or "t", raw))
        return False


def parse(text: str) -> Item:
    root = Item("__root__", children=[])
    stack = [root]
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s == "}":
            if len(stack) > 1:
                stack.pop()
            continue
        m = _BLOCK.match(s)
        if m:
            node = Item(m.group(1), children=[])
            stack[-1].children.append(node)
            stack.append(node)
            continue
        m = _SCALAR.match(s)
        if m:
            stack[-1].children.append(Item(m.group(1), m.group(2), m.group(3)))
            continue
        # 未识别行原样保留为注释型标量
        stack[-1].children.append(Item("__raw__", None, s))
    return root


def to_text(root: Item) -> str:
    out: list[str] = []

    def emit(item: Item, depth: int):
        pad = "  " * depth
        if item.is_block:
            out.append(f'{pad}"{item.key}" {{')
            for ch in item.children:
                emit(ch, depth + 1)
            out.append(pad + "}")
        elif item.key == "__raw__":
            out.append(pad + (item.raw or ""))
        else:
            if item.typ:
                out.append(f'{pad}"{item.key}":{item.typ} = {item.raw}')
            else:
                out.append(f'{pad}"{item.key}" = {item.raw}')

    for ch in root.children:
        emit(ch, 0)
    return "\n".join(out) + "\n"


def fmt_num(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    try:
        f = float(v)
    except Exception:
        return str(v)
    if f == int(f) and abs(f) < 1e12:
        return str(int(f))
    return ("%.6g" % f)


def fmt_str(v) -> str:
    return '"' + str(v).replace('"', '\\"') + '"'
