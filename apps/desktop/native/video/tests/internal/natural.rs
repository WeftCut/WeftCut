use super::Natural;

#[test]
fn subtraction_rejects_unconsumed_high_limbs_even_without_a_borrow() {
    let low = Natural(vec![7]);
    let larger = Natural(vec![3, 1]);
    assert!(low.minus(&larger).is_err());
}
