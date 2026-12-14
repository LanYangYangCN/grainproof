SELECT o.region,
       SUM(o.total) AS revenue,
       AVG(o.total) AS avg_total,
       COUNT(*)     AS rows_seen
FROM orders o
LEFT JOIN items i ON i.order_id = o.id
GROUP BY o.region
