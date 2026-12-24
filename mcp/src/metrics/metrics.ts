// Password metrics. A password is not retained and is not returned.
// Length and entropy count Unicode code points, matching the Go rune count.
// There is no username masking and no HIBP prefix.

import { createHash } from "node:crypto";

import type { Strength } from "../model/model.ts";

const SYMBOLS = new Set(["!", "@", "#", "$", "%", "^", "&", "*"]);
const HAS_DIGIT = /\p{Nd}/u;
const HAS_LOWER = /\p{Ll}/u;
const HAS_UPPER = /\p{Lu}/u;
const HAS_SYMBOL = /[!@#$%^&*]/;

type Classification = {
  length: number;
  hasDigit: boolean;
  hasLower: boolean;
  hasUpper: boolean;
  hasSymbol: boolean;
};

export function codePointLength(text: string): number {
  let length = 0;
  for (const _rune of text) length += 1;
  return length;
}

function classify(password: string): Classification {
  return {
    length: codePointLength(password),
    hasDigit: HAS_DIGIT.test(password),
    hasLower: HAS_LOWER.test(password),
    hasUpper: HAS_UPPER.test(password),
    hasSymbol: HAS_SYMBOL.test(password),
  };
}

export function strength(password: string): Strength {
  const c = classify(password);
  const length = c.length;

  if (c.hasDigit && c.hasLower && c.hasUpper && c.hasSymbol) {
    if (length > 15) return "VeryStrong";
    if (length > 12) return "Strong";
    if (length > 10) return "Moderate";
    if (length > 6) return "Weak";
  }
  
  if (c.hasDigit && c.hasLower && c.hasUpper) {
    if (length > 16) return "VeryStrong";
    if (length > 13) return "Strong";
    if (length > 10) return "Moderate";
    if (length > 6) return "Weak";
  }
  
  if (c.hasLower && c.hasUpper && !c.hasDigit && !c.hasSymbol) {
    if (length > 17) return "VeryStrong";
    if (length > 14) return "Strong";
    if (length > 11) return "Moderate";
    if (length > 6) return "Weak";
  }
  
  if (c.hasUpper && !c.hasLower && !c.hasDigit && !c.hasSymbol) {
    if (length > 17) return "Strong";
    if (length > 13) return "Moderate";
    if (length > 8) return "Weak";
  }
  
  if (c.hasLower && !c.hasUpper && !c.hasDigit && !c.hasSymbol) {
    if (length > 17) return "Strong";
    if (length > 13) return "Moderate";
    if (length > 8) return "Weak";
  }
  
  if (c.hasDigit && !c.hasLower && !c.hasUpper && !c.hasSymbol) {
    if (length > 11) return "Weak";
  }
  
  return "VeryWeak";
}

export function entropy(password: string): number {
  const counts = new Map<string, number>();
  let length = 0;
  for (const rune of password) {
    counts.set(rune, (counts.get(rune) ?? 0) + 1);
    length++;
  }
  if (length === 0) return 0;

  let perCharacter = 0;
  for (const count of counts.values()) {
    const p = count / length;
    perCharacter -= p * Math.log2(p);
  }
  return perCharacter * length;
}

// SHA-256 of the password bytes followed by the user id bytes.
export function hash(password: string, userId: string): string {
  return createHash("sha256").update(password).update(userId).digest("hex");
}


