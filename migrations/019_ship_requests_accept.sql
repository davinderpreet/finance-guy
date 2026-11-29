-- ship_requests also carries 'accept' (Best Buy OR21: accept all lines of an order waiting for acceptance).
ALTER TABLE finance.ship_requests DROP CONSTRAINT IF EXISTS ship_requests_action_check;
ALTER TABLE finance.ship_requests ADD CONSTRAINT ship_requests_action_check CHECK (action IN ('quote', 'buy', 'accept'));
