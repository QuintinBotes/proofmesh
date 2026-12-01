CREATE TABLE gizmos (
  id INT PRIMARY KEY,
  gizmo_name VARCHAR(50),
  weight INT
);

CREATE TABLE parts (
  id INT PRIMARY KEY,
  name VARCHAR(20),
  gizmo_id INT,
  part_sku VARCHAR(5),
  extra TEXT
);
