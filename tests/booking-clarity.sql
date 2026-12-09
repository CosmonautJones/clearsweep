-- 1.6.0 (migration 20261209000027): the quote's base line says what the base price covers, and plan
-- perks describe credits the way they are earned. Run against a migrated, disposable *demo* database
-- with psql -v ON_ERROR_STOP=1. Rolls back.
begin;

do $$
declare q jsonb; first_label text;
begin
  -- 1. A small home: the base line names what the base covers, never as "N bd / N ba".
  q := public.compute_quote_base('baseline_deep', 'deep', 900, 2, 1, '{}', 'moderate', null, null, null, null);
  first_label := q -> 'lines' -> 0 ->> 'label';
  if first_label not like 'Deep-clean base price (covers homes up to % sq ft, % bed, % bath)' then
    raise exception 'test 1: unexpected base label %', first_label;
  end if;
  if first_label like '% bd / %' then raise exception 'test 1: old label still present'; end if;
  if exists (select 1 from jsonb_array_elements(q -> 'lines') l where l ->> 'label' like '+% bedroom%') then
    raise exception 'test 1: a 2-bed home should not get an extra-bedroom line';
  end if;

  -- 2. Totals are unchanged by the relabel: base plus extras still add up.
  if (q ->> 'total')::numeric <> (select sum((l ->> 'amount')::numeric) from jsonb_array_elements(q -> 'lines') l) then
    raise exception 'test 2: line amounts no longer add up to the total';
  end if;

  -- 3. Perks no longer promise credits "per year"; each plan keeps its own number.
  if exists (select 1 from subscription_plans, unnest(perks) p where p ~* 'credits? */ *year') then
    raise exception 'test 3: a perk still says credits per year';
  end if;
  if exists (select 1 from subscription_plans sp where not exists (
      select 1 from unnest(sp.perks) p where p = format('About %s free deep clean%s a year (1 per 12 visits)',
        sp.deep_credits_per_year, case when sp.deep_credits_per_year = 1 then '' else 's' end))) then
    raise exception 'test 3: a plan lost its deep-clean perk';
  end if;

end $$;

rollback;
