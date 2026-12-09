import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_PARENT_ORIGINS, parentOrigins } from './parentOrigins';

describe('Cast sender parent origins', () => {
  it('allows only the exact one-command contributor origin by default', () => {
    expect([...parentOrigins()]).toEqual(['http://localhost:5173']);
  });

  it('accepts the build-time space/comma format without widening origins', () => {
    expect([...parentOrigins('https://one.example, https://two.example')]).toEqual([
      'https://one.example',
      'https://two.example',
    ]);
    expect(parentOrigins().has('http://localhost:5174')).toBe(false);
  });

  it('keeps the bundled default in the server CSP, and leaves the deployment origin to the image build', () => {
    const rust = readFileSync(new URL('../../../src/cast.rs', import.meta.url), 'utf8');
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    expect(rust.match(/None => "([^"]+)",/)?.[1]).toBe(DEFAULT_PARENT_ORIGINS);
    expect(dockerfile).not.toMatch(/ARG DEN_PARENT_ORIGINS=/);
    expect(dockerfile).toContain('DEN_PARENT_ORIGINS is required');
  });
});
