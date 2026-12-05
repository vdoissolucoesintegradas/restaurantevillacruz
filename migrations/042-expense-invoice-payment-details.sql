ALTER TABLE expenses ADD COLUMN IF NOT EXISTS invoice_access_key text;
ALTER TABLE launch_responsibles ADD COLUMN IF NOT EXISTS phone text;

INSERT INTO launch_responsibles(id,unit_id,name,job_role)
SELECT md5(u.id || ':expense-default-caio'),u.id,'Caio','Gerente'
FROM business_units u
WHERE NOT EXISTS (
  SELECT 1 FROM launch_responsibles r
  WHERE r.unit_id=u.id AND lower(trim(r.name))='caio' AND lower(trim(r.job_role))='gerente'
)
ON CONFLICT DO NOTHING;
