-- Phase 8: the owner rates the generated business profile (a pilot gate measure).
alter table business_profiles
  add column rating integer check (rating between 1 and 5),
  add column rating_note text,
  add column rated_at timestamptz;
