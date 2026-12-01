-- The columns the schema declares. orders has no status and no customer_id column here, so a write that names them has no column symbol to link to.
create table customers (
  id int primary key,
  email text not null,
  full_name text,
  notes text
);

create table orders (
  id int primary key,
  total numeric
);
