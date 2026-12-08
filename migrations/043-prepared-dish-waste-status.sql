ALTER TABLE prepared_dish_waste
  DROP CONSTRAINT IF EXISTS prepared_dish_waste_status_check;
ALTER TABLE prepared_dish_waste
  ADD CONSTRAINT prepared_dish_waste_status_check
  CHECK (status IN ('unsold', 'discarded', 'expired', 'spoiled'));
