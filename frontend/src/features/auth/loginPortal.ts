export type LoginPortal = 'scholar' | 'staff';

/** The sign-in page has two clearly labelled portals; the staff one is selected with ?portal=staff. */
export function readPortal(params: URLSearchParams): LoginPortal {
  return params.get('portal') === 'staff' ? 'staff' : 'scholar';
}
