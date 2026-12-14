import { describe, it, expect } from 'vitest';
import { apiErrorMessage, demoReadOnlyMessage } from '../apiError';

describe('apiErrorMessage', () => {
  it('pulls the server message out of apiRequest\'s "<status>: <json>" error', () => {
    expect(apiErrorMessage(new Error('500: {"message":"Failed to delete claim"}'), 'x')).toBe('Failed to delete claim');
    expect(apiErrorMessage(new Error('409: {"message":"This claim still has linked payment postings, so it can\'t be deleted.","code":"has_linked_records"}'), 'x'))
      .toBe("This claim still has linked payment postings, so it can't be deleted.");
  });
  it('accepts an {error} body and plain text', () => {
    expect(apiErrorMessage(new Error('400: {"error":"Unsupported API version"}'), 'x')).toBe('Unsupported API version');
    expect(apiErrorMessage(new Error('502: Bad Gateway'), 'x')).toBe('Bad Gateway');
    expect(apiErrorMessage(new Error('Submission is taking too long.'), 'x')).toBe('Submission is taking too long.');
  });
  it('falls back when there is nothing usable', () => {
    expect(apiErrorMessage(new Error(''), 'Please try again.')).toBe('Please try again.');
    expect(apiErrorMessage(new Error('500: {"detail":1}'), 'Please try again.')).toBe('{"detail":1}');
    expect(apiErrorMessage(undefined, 'Please try again.')).toBe('Please try again.');
  });
});

describe('demoReadOnlyMessage', () => {
  const body = '{"message":"This is a demo. The shared payer list is read-only here.","code":"demo_catalog_read_only","demo":true}';
  it('returns the demo explanation only for a response carrying the demo code', () => {
    expect(demoReadOnlyMessage(new Error(`403: ${body}`))).toBe('This is a demo. The shared payer list is read-only here.');
  });
  it('is null for every other error, so nothing changes outside the demo', () => {
    expect(demoReadOnlyMessage(new Error('403: {"message":"Access denied. Admin role required."}'))).toBeNull();
    expect(demoReadOnlyMessage(new Error('500: {"message":"Failed to add payer"}'))).toBeNull();
    expect(demoReadOnlyMessage(new Error('403: {"code":"demo_catalog_read_only"}'))).toBeNull();
    expect(demoReadOnlyMessage(new Error('502: Bad Gateway'))).toBeNull();
    expect(demoReadOnlyMessage(new Error('403: {not json'))).toBeNull();
    expect(demoReadOnlyMessage(undefined)).toBeNull();
  });
});
