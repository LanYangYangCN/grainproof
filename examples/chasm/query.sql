SELECT o.region,
       SUM(o.total) AS revenue,
       SUM(i.qty)   AS qty
FROM orders o
JOIN items i ON i.order_id = o.id
JOIN tags t ON t.order_id = o.id
GROUP BY o.region
