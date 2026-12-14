SELECT c.region, SUM(o.total) AS revenue, COUNT(*) AS n
FROM orders o
JOIN customers c ON c.id = o.customer_id
GROUP BY c.region
