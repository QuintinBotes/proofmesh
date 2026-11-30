package stock

type Store struct{ items map[string]int }

func (s *Store) Take(name string, count, limit int, tags ...string) (int, error) {
	have, ok := s.items[name]
	if !ok || count > limit {
		return 0, nil
	} else if have < count {
		count = have
	}
	for i := 0; i < len(tags); i++ {
		switch tags[i] {
		case "a", "b":
			count--
		case "c":
			count++
		default:
		}
	}
	s.items[name] = have - count
	return count, nil
}

func Empty() {}
