-- Reassign the four algorithmic Central-save methods to the confirmed cumulative districts.
-- Manual number selection remains a separate North-only feature and is not counted as a generator.
update public.central_generation_methods
set district = case method_key
  when 'south_filter_combination' then 'west'
  when 'west_standard_combination' then 'north'
  else district
end,
updated_at = now()
where method_key in ('south_filter_combination','west_standard_combination');

-- Keep method labels clear in Central history.
update public.central_generation_methods
set method_label = case method_key
  when 'west_standard_combination' then '조건 조합 생성'
  when 'south_filter_combination' then '필터 조합'
  else method_label
end,
updated_at = now()
where method_key in ('west_standard_combination','south_filter_combination');
