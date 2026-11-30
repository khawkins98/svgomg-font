/**
 * Query a single DOM element within `root` (defaults to `document`).
 *
 * @param {string} sel
 * @param {ParentNode} [root=document]
 * @returns {Element | null}
 */
export const $ = (sel, root = document) => root.querySelector(sel);

/**
 * Clone a `<template>` element's content by ID, returning `null` if absent.
 *
 * @param {string} id
 * @returns {DocumentFragment | null}
 */
export function cloneTemplate(id) {
  return document.getElementById(id)?.content?.cloneNode(true) ?? null;
}

/**
 * Create a DOM element with attributes/properties and text or Element children.
 *
 * @param {string} tag
 * @param {Record<string, unknown>} [attrs]
 * @param {...(Node|string|null|undefined|false)} children
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}
